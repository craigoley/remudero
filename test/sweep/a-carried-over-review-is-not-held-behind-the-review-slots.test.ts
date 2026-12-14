/**
 * W1-T16861 — A CARRIED-OVER REVIEW IS NOT HELD BEHIND THE REVIEW SLOTS.
 *
 * A reuse-mode review (W1-T9047) re-posts the verdict of an unchanged contract and own diff: it runs no reviewer and no
 * proofs. Both passes admitted it under the semantic review admission bound, so while the lane was saturated a cheap
 * carry-over waited as long as a full review. Each fixture holds the only review slot (width 1) with a running review,
 * then drives a production-shaped carry-over through the production reuse runner (src/cli/commands/sweep.ts).
 */
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";

import { buildSweepEffects as commandEffects, type SweepCommandHost } from "#src/cli/commands/sweep.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, priorReviewVerdictFromLedger, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, buildSweepEffects as libEffects, reviewAdmissionBound, runSweep, runSweepLightPass,
  withFullSweepRepairAdmission, type BuildSweepEffectsDeps, type OpenPrView, type ReviewDispatchMode, type SweepDeps,
  type SweepPolicy,
} from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-13T17:25:00Z");
const ONE_LANE: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
const CODE = "c".repeat(40);
const JUDGED = "a".repeat(40);
const BASE = "b".repeat(40);
const MOVED_BASE = "e".repeat(40);
const CRITERION = { claim: "W1-T16861 the carried-over verdict stands", proof: "grep: W1-T16861 in src/x.ts" };
const DIFF = "diff --git a/src/x.ts b/src/x.ts\n+W1-T16861\n";
const BOUND_ZERO = /^not admitted this pass: semantic post-review admission bound 0, in-flight 1/;
type Surface = "light" | "full";
const SURFACES: readonly Surface[] = ["light", "full"];

// One gh stub for the whole file, on PATH before any review runs: a detached review must never outlive it.
const shim = ghShim([
  { when: "/statuses?", stdout: "[[]]\n" },
  { when: "statuses/", stdout: "{}\n" },
  { when: "pulls/", stdout: "{\"state\":\"open\",\"merged\":false}\n" },
]);
const pathBefore = process.env.PATH;
process.env.PATH = `${shim.dir}:${pathBefore}`;
after(() => { process.env.PATH = pathBefore; });

const url = (n: number): string => `https://github.com/acme/scratch/pull/${n}`;
const headOf = (n: number): string => String(n).padStart(40, "d");

function head(n: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: n, prUrl: url(n), taskId: `W1-T${n}`, headSha: headOf(n), reviewInputDigest: `v2:${n}`, reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, isPlanFiling: false,
    priorReviewAttemptsForInput: 0, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    createdAt: new Date(NOW - 3_600_000 + n).toISOString(), ...over,
  };
}

function verdict(): ReviewVerdict {
  return judgeReview([CRITERION], { diff: DIFF, report: "W1-T16861 the carried-over verdict stands.", headCheckoutDir: "/head",
    execProof: () => "pass" });
}

/** The prior head's review.posted row, as the reviewer writes it. `drop` removes fields an older or partial row lacks. */
function judged(n: number, drop: readonly string[] = []): Record<string, unknown> {
  const row: Record<string, unknown> = {
    run_id: `review-prior-${n}`, task_id: `W1-T${n}`, step: "review.posted", state: "success", context: "remudero-review",
    pr_url: url(n), head_sha: JUDGED, review_input_digest: `v2:prior-${n}`, decision_verdict: verdict(),
    reviewer_code_sha: CODE, reviewer_outcome: "success", own_diff_digest: `sha256:own-${n}`, merge_base_sha: BASE,
    review_contract_digest: `sha256:contract-${n}`,
  };
  for (const key of drop) delete row[key];
  return row;
}

/** W1-T9047 facts as buildOpenPrViews derives them: the reviewed side from the ledger's last verdict for this PR, and a
 *  current own diff and contract equal to it (a refresh that took only main). */
function carriedOver(ledgerPath: string, n: number, currentMergeBaseSha = BASE): OpenPrView {
  const prior = priorReviewVerdictFromLedger(readLedgerLines(ledgerPath), `W1-T${n}`, url(n));
  assert.ok(prior, `PR ${n} has a prior verdict on the ledger`);
  return head(n, {
    reviewOrphanedByPush: true, reviewedHeadSha: prior.headSha, reviewedOwnDiffDigest: prior.ownDiffDigest,
    reviewedMergeBaseSha: prior.mergeBaseSha, reviewedContractDigest: prior.reviewContractDigest,
    currentOwnDiffDigest: prior.ownDiffDigest, currentContractDigest: prior.reviewContractDigest, currentMergeBaseSha,
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Waits until no review this file started is still running, and none started over five 10 ms polls: the light pass
 *  detaches its reviews, and a reuse runner reads the ledger and GitHub before it settles. */
async function quiesce(running: ReadonlySet<Promise<unknown>>): Promise<void> {
  let idle = 0;
  for (let polls = 0; polls < 1000 && idle < 5; polls++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    idle = running.size === 0 ? idle + 1 : 0;
  }
  assert.equal(running.size, 0, "every started review settled");
}

/** A light pass whose one full review holds the only slot until released. */
async function saturate(t: TestContext): Promise<{ release: () => Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const deps: SweepDeps = {
    log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async () => { await gate; },
    ledgerPath: writeLedger([], { scope: t }).path, runId: "SWEEP-T16861-HOLD", now: () => NOW,
  };
  await runSweepLightPass([head(16000)], deps, ONE_LANE);
  assert.deepEqual(reviewAdmissionBound(1), { bound: 0, inFlight: 1 }, "precondition: the one review slot is taken");
  let released = false;
  const release = async (): Promise<void> => {
    if (!released) open();
    released = true;
    await settle();
  };
  t.after(release);
  return { release };
}

interface Started { pr: number; mode: ReviewDispatchMode; inFlight: number }

/** The sweep wired to the production post-review effect and the production reuse runner, GitHub behind a gh shim. */
function production(t: TestContext, priorRows: Array<Record<string, unknown>>) {
  const ledger = writeLedger([], { scope: t });
  for (const row of priorRows) appendLedger(ledger.path, row as Parameters<typeof appendLedger>[1]);
  const steps: Array<Record<string, unknown>> = [];
  const fullReviews: Array<{ pr: number; inFlight: number }> = [];
  const unexpected = (): never => { throw new Error("the carry-over made an unexpected host call"); };
  const host = {
    freshTreeGit: unexpected,
    realDeps: () => ({ reviewWorktree: { addWorktree: unexpected } }),
    buildFreshTreeReviewRunner: () => unexpected,
    buildReviewerCodeFreshnessGate: () => ({ call: unexpected, staleThisPass: () => undefined }),
    buildBaseReproductionProbe: () => unexpected, buildImportClosureRead: () => unexpected,
    buildRequiredFixReviewRunner: () => unexpected, readyDraftViaGh: () => unexpected,
    reviewPostedDescription: (posted: { summary: string }) => posted.summary,
  } as unknown as SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>;
  const effects = commandEffects(host, {
    owner: "acme", repo: "scratch", localRepoName: "not-scratch", config: { root: ledger.dir } as never, ledgerPath: ledger.path,
    runId: "SWEEP-T16861", plan: { tasks: [], byId: new Map() } as never, log: (step, extra = {}) => steps.push({ step, ...extra }),
    reviewRunner: async (prNumber: number) => {
      fullReviews.push({ pr: prNumber, inFlight: reviewAdmissionBound(1).inFlight });
      return 0;
    },
    reviewerCodeFreshnessImpl: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
  });
  const started: Started[] = [];
  const running = new Set<Promise<unknown>>();
  const deps: SweepDeps = {
    log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => assert.fail("no fix is dispatched"),
    escalate: () => assert.fail("nothing escalates"),
    postReview: (pr, mode = { kind: "full-review" }, attempt, onPhase) => {
      started.push({ pr: pr.prNumber, mode, inFlight: reviewAdmissionBound(1).inFlight });
      const work = Promise.resolve(withLiveWritesAllowed(() => effects.postReview!(pr, mode, attempt, onPhase)));
      running.add(work);
      void work.then(() => running.delete(work), () => running.delete(work));
      return work;
    },
    ledgerPath: ledger.path, runId: "SWEEP-T16861", now: () => NOW,
  };
  const pass = async (surface: Surface, prs: OpenPrView[]): Promise<void> => {
    if (surface === "light") await runSweepLightPass(prs, deps, ONE_LANE);
    else await runSweep(prs, withFullSweepRepairAdmission(deps), ONE_LANE);
    await quiesce(running);
  };
  const rows = () => readLedgerLines(ledger.path);
  const disposed = (n: number) => rows().findLast((row) => row.step === "sweep.disposed" && row.pr_number === n);
  const statusPosts = (n: number) => shim.calls().filter((call) => call.includes(`statuses/${headOf(n)}`) && /state=/.test(call));
  return { path: ledger.path, deps, pass, rows, disposed, statusPosts, started, fullReviews, steps };
}

test("W1-T16861 criterion 1: at review admission bound 0 a carried-over head is admitted and its verdict re-posted, while full-review and discriminate-only heads stay not admitted", async (t) => {
  for (const surface of SURFACES) {
    const hold = await saturate(t);
    const [full, discriminate, reuse] = surface === "light" ? [16101, 16102, 16103] : [16111, 16112, 16113];
    const f = production(t, [judged(discriminate), judged(reuse)]);
    const queue = [head(full), carriedOver(f.path, discriminate, MOVED_BASE), carriedOver(f.path, reuse)];
    await f.pass(surface, queue);

    assert.deepEqual(f.started.map((s) => [s.pr, s.mode.kind]), [[reuse, "reuse"]], `${surface}: only the carry-over starts`);
    assert.equal(f.started[0]!.inFlight, 1, `${surface}: the carry-over took no review slot (only the held review is in flight)`);
    const posted = f.rows().filter((row) => row.step === "review.posted" && row.head_sha === headOf(reuse));
    assert.equal(posted.length, 1, `${surface}: the prior verdict is re-posted for the new head`);
    assert.equal(posted[0]!.review_reused, true);
    assert.equal(posted[0]!.effective_review_mode, "verdict-reuse");
    assert.equal(posted[0]!.reused_from_head_sha, JUDGED);
    assert.equal(f.statusPosts(reuse).length, 1, `${surface}: one remudero-review status is posted on the carried-over head`);
    assert.match(f.statusPosts(reuse)[0]!, /state=success/);
    assert.deepEqual(f.fullReviews, [], `${surface}: no full review ran`);
    for (const held of [full, discriminate]) {
      assert.equal(f.disposed(held)?.acted, false, `${surface}: PR ${held} is not admitted`);
      assert.match(String(f.disposed(held)?.stand_down_reason), BOUND_ZERO, `${surface}: PR ${held} waits for the bound`);
    }
    assert.deepEqual(reviewAdmissionBound(1), { bound: 0, inFlight: 1 }, `${surface}: the held review still owns the slot`);
    await hold.release();
  }
});

test("W1-T16861 criterion 2: a carry-over admitted outside the bound that cannot reuse its verdict starts no full review and posts nothing; a later pass reviews it in full under the bound", async (t) => {
  for (const surface of SURFACES) {
    const hold = await saturate(t);
    // Unreadable reviewer code on the prior verdict (an older row), and no readable prior verdict at all.
    const [staleCode, noVerdict] = surface === "light" ? [16201, 16202] : [16211, 16212];
    const f = production(t, [judged(staleCode, ["reviewer_code_sha"]), judged(noVerdict, ["decision_verdict"])]);
    const heads = [carriedOver(f.path, staleCode), carriedOver(f.path, noVerdict)];
    await f.pass(surface, heads);

    assert.deepEqual(f.started.map((s) => [s.pr, s.mode.kind]).sort(), [[staleCode, "reuse"], [noVerdict, "reuse"]],
      `${surface}: both carry-overs were admitted at bound 0`);
    assert.deepEqual(f.fullReviews, [], `${surface}: THE CLAIM: no full review starts outside the bound`);
    for (const n of [staleCode, noVerdict]) {
      assert.deepEqual(f.statusPosts(n), [], `${surface}: PR ${n}: no status is posted`);
      assert.equal(f.rows().some((row) => row.step === "review.posted" && row.head_sha === headOf(n)), false, `${surface}: PR ${n}: no verdict row`);
      // No strike and no retry key: the head is simply re-derived by a later pass.
      assert.equal(f.rows().some((row) => (row.step === "review.post_refused" || row.step === "sweep.action_failed") && row.head_sha === headOf(n)),
        false, `${surface}: PR ${n}: nothing is charged against the head`);
    }
    const declined = f.steps.find((row) => row.step === "sweep.review_reuse_discrimination_fallback" && row.pr_number === staleCode);
    assert.equal(declined?.effective_review_mode, "none", `${surface}: the declined fallback names no review`);
    assert.match(String(declined?.fallback_reason), /^prior-reviewer-code-unreadable/);
    assert.equal(f.steps.some((row) => row.step === "sweep.review_reuse_unreadable" && row.pr_number === noVerdict), true);

    // The slot frees: the next pass takes each head under the bound, and its reuse falls back to a full review as today.
    await hold.release();
    assert.deepEqual(reviewAdmissionBound(1), { bound: 1, inFlight: 0 });
    for (const view of heads) await f.pass(surface, [view]);
    assert.deepEqual(f.fullReviews, [{ pr: staleCode, inFlight: 1 }, { pr: noVerdict, inFlight: 1 }],
      `${surface}: a later pass reviews each head in full, holding the slot it took`);
  }

  // Without a reuse runner the effect would hand any non-full mode to the full reviewer: an outside-bound reuse does not.
  const ledger = writeLedger([], { scope: t });
  const reviewed: number[] = [];
  const effects = libEffects({ owner: "acme", repo: "scratch", ledgerPath: ledger.path, runId: "SWEEP-T16861-UNWIRED",
    config: { root: ledger.dir }, plan: { tasks: [], byId: new Map() }, log: () => {},
    reviewRunner: async (prNumber: number) => { reviewed.push(prNumber); return 0; } } as unknown as BuildSweepEffectsDeps);
  await effects.postReview!(head(16220), { kind: "reuse", judgedHeadSha: JUDGED, outsideAdmissionBound: true });
  assert.deepEqual(reviewed, [], "an outside-bound reuse with no reuse runner starts no full review");
  await effects.postReview!(head(16221), { kind: "reuse", judgedHeadSha: JUDGED });
  assert.deepEqual(reviewed, [16221], "a bounded reuse with no reuse runner is unchanged");
});

test("W1-T16861 criterion 3: full-review, discriminate-only and restore admission is unchanged, and a carry-over with a free slot behaves as before, fallback included", async (t) => {
  for (const surface of SURFACES) {
    const base = surface === "light" ? 16300 : 16350;
    const [full, discriminate, restore, reuse] = [base + 1, base + 2, base + 3, base + 4];
    const restorable = { ...judged(restore), head_sha: headOf(restore), review_input_digest: `v2:${restore}` };
    const queue = (path: string): OpenPrView[] => [
      head(full), carriedOver(path, discriminate, MOVED_BASE),
      // W1-T11729: a delivered verdict whose status regressed to pending on the same head and input.
      head(restore, { reviewState: "pending", reviewPendingOwnerDead: true, reviewPendingSince: new Date(NOW - 600_000).toISOString() }),
    ];

    // At bound 0 each mode keeps its path, as measured on main before this change: full-review and discriminate-only
    // wait for the bound on both passes; a restore runs no review and keeps its path (the light pass's outcome-deduped
    // heads reach it at action time, the full pass queues it under the bound).
    const hold = await saturate(t);
    const held = production(t, [judged(discriminate), restorable]);
    await held.pass(surface, queue(held.path));
    assert.deepEqual(held.started.map((s) => [s.pr, s.mode.kind]), surface === "light" ? [[restore, "restore"]] : [],
      `${surface}: no full-review or discriminate-only head starts at bound 0`);
    for (const n of surface === "light" ? [full, discriminate] : [full, discriminate, restore]) {
      assert.equal(held.disposed(n)?.acted, false, `${surface}: PR ${n} is not admitted`);
      assert.match(String(held.disposed(n)?.stand_down_reason), BOUND_ZERO, `${surface}: PR ${n} names the bound`);
    }
    await hold.release();

    // With a free slot each is admitted in its own mode, holding the slot as before.
    const modes: Array<[number, string]> = [];
    for (const view of queue(held.path)) {
      const free = production(t, [judged(discriminate), restorable]);
      free.deps.postReview = async (pr, mode = { kind: "full-review" }) => { modes.push([pr.prNumber, mode.kind]); };
      await free.pass(surface, [view]);
    }
    assert.deepEqual(modes, [[full, "full-review"], [discriminate, "discriminate-only"], [restore, "restore"]],
      `${surface}: each bounded mode is admitted with a free slot`);

    // A carry-over with a free slot takes it, and its reuse runner still falls back to a full review.
    const free = production(t, [judged(reuse, ["reviewer_code_sha"])]);
    await free.pass(surface, [carriedOver(free.path, reuse)]);
    assert.deepEqual(free.started.map((s) => [s.pr, s.mode]), [[reuse, { kind: "reuse", judgedHeadSha: JUDGED }]],
      `${surface}: the carry-over is dispatched as before`);
    assert.deepEqual(free.fullReviews, [{ pr: reuse, inFlight: 1 }], `${surface}: its fallback runs a full review in the slot it took`);
    assert.deepEqual(reviewAdmissionBound(1), { bound: 1, inFlight: 0 }, `${surface}: the slot is returned`);
  }
});
