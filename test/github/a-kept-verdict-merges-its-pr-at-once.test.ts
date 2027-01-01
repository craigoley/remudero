/**
 * W1-T17759 — a review that keeps its verdict arms its PR's merge at once, as a full review does.
 *
 * OBSERVED 2026-12-21 on #23093: a proof-only re-run posted success at 22:46:35Z and stopped. No automerge row followed,
 * and the PR waited for a later sweep pass. A full review arms right after it posts (armIfVerdictPermitsAsync); the
 * proof-only re-run, the exact reuse and the status restore only posted.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { holdReviewHead, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { OpenPrView, ReviewReuseInputs } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";

const SHA = "1775900c0de000000000000000000000000000ab";
const PR_NUMBER = 23093;
const PR_URL = `https://github.com/acme/remudero/pull/${PR_NUMBER}`;
const TASK = "W1-T17759";
const DIGEST = "v2:t17759";
const CODE_SHA = "c".repeat(40);
const PENDING_SINCE = "2026-12-21T22:44:08.000Z";
const PASS = {
  state: "success", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  summary: "remudero-review: PASS — 1/1 criteria met",
  criteria: [{ claim: "the change ships", proof: "grep: ships in src/x.ts", met: true, floorMet: true, reason: "proof passed", proof_exec: "executed_pass" }],
} as ReviewVerdict;
const MODES = ["discriminate-only", "reuse", "restore"] as const;
/** The sweep's review attempt, which holds the head until the attempt settles. */
const ATTEMPT = "review-PR23093-attempt";

type Options = { verdict?: ReviewVerdict; pr?: Partial<OpenPrView>; repoMode?: "shadow" | "live"; armThrows?: boolean; headProof?: "pass" | "fail"; statuses?: string;
  /** The run that holds the head while the arm updates the branch: a live review writes such a hold. */
  heldBy?: string };

async function keptReview(t: TestContext, mode: typeof MODES[number], options: Options = {}) {
  const held = options.heldBy === undefined ? undefined : holdInstance(t);
  const root = held?.root ?? mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17759-`));
  if (held === undefined) t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = held?.ledgerPath ?? join(root, "ledger.ndjson");
  if (options.heldBy !== undefined) t.after(holdReviewHead({ prUrl: PR_URL, headSha: SHA }, { ledgerPath, runId: options.heldBy }));
  const shim = ghShim([
    { when: "/update-branch", stdout: "{}" },
    { when: "/statuses?", stdout: options.statuses ?? "[[]]" },
    { when: "/commits/", stdout: '{"statuses":[]}' },
    { when: `pulls/${PR_NUMBER}`, stdout: '{"state":"open","merged":false}' },
    { when: "pr diff", stdout: "diff --git a/src/x.ts b/src/x.ts\n+ships\n" },
  ], { kind: "t17759" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  const steps: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const armed: Array<{ prUrl: string; taskId: string | undefined; afterPost: boolean }> = [];
  const updates: Array<{ ok: boolean; heldByReview?: true; error?: string } | undefined> = [];
  const posted = () => shim.calls().some((call) => call.includes("context=remudero-review") && call.includes("state=success"));
  try {
    appendLedger(ledgerPath, { run_id: "prior", task_id: TASK, step: "review.posted", ts: "2026-12-21T22:34:00.000Z", state: (options.verdict ?? PASS).state,
      head_sha: SHA, pr_url: PR_URL, review_input_digest: DIGEST, reviewer_code_sha: CODE_SHA, reviewer_outcome: "success",
      decision_verdict: options.verdict ?? PASS });
    appendLedger(ledgerPath, { run_id: "takeover", task_id: TASK, step: "review.pending_posted", ts: PENDING_SINCE,
      pr_url: PR_URL, head_sha: SHA, review_input_digest: DIGEST });
    const effects = buildSweepEffects({
      owner: "acme", repo: "remudero", localRepoName: "not-remudero", config: { root } as never, ledgerPath, runId: "t17759-sweep",
      plan: { tasks: [], byId: new Map() } as never, repoMode: options.repoMode ?? "live",
      log: (step, fields) => steps.push({ step, fields: (fields ?? {}) as Record<string, unknown> }),
      reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: CODE_SHA, originMainSha: CODE_SHA, advance: "none" as const }),
      reviewRunner: async () => { steps.push({ step: "full-review", fields: {} }); return 0; },
      materializeReviewWorktreeImpl: () => ({ worktreePath: "/head" }),
      buildBaseProofDirImpl: () => ({ baseCheckoutDir: "/base", baseUnreadablePaths: new Set<string>(), baseIsCheckout: true, addedTestFiles: new Set<string>() }),
      reviewReuseExecProofImpl: (_proof: string, cwd: string) => cwd === "/head" ? options.headProof ?? "pass" : "fail",
      worktreeRemoveImpl: () => {},
      armImpl: async (prUrl, taskId, armDeps) => {
        armed.push({ prUrl, taskId, afterPost: posted() });
        if (options.heldBy !== undefined) updates.push(await armDeps?.updateBranch?.(prUrl));
        if (options.armThrows) throw new Error("the merge call failed");
        return "armed" as const;
      },
    });
    const pr = {
      prNumber: PR_NUMBER, prUrl: PR_URL, taskId: TASK, headSha: SHA, reviewInputDigest: DIGEST,
      reviewState: mode === "restore" ? "pending" : "none", reviewPendingSince: mode === "restore" ? PENDING_SINCE : undefined,
      reviewPendingOwnerDead: mode === "restore" ? true : undefined, checksState: "green", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: "2026-12-21T22:00:00Z", autoMergeArmed: false, body: `Remudero-Task: ${TASK}`,
      currentOwnDiffDigest: "sha256:own", currentMergeBaseSha: "base-now", ...options.pr,
    } as OpenPrView & Partial<ReviewReuseInputs>;
    const inputKey = `input:${JSON.stringify([TASK, PR_URL, SHA, DIGEST])}`;
    const code = await withLiveWritesAllowed(() => effects.postReview!(pr, mode === "restore"
      ? { kind: "restore", judgedHeadSha: SHA, regressionKey: `${inputKey}|${PENDING_SINCE}` }
      : { kind: mode, judgedHeadSha: SHA }, options.heldBy === undefined ? undefined : ATTEMPT));
    return { code, armed, updates, steps, posted: posted(), rows: readLedgerLines(ledgerPath), calls: shim.calls() };
  } finally {
    process.env.PATH = priorPath;
  }
}

test("W1-T17759 criterion 1: a proof-only re-run, a reused verdict and a restored status each arm the merge after posting their pass", async (t) => {
  for (const mode of MODES) {
    const out = await keptReview(t, mode);
    assert.equal(out.posted, true, `${mode}: the pass is posted`);
    assert.equal(out.steps.some((s) => s.step === "full-review"), false, `${mode}: no full review ran`);
    assert.deepEqual(out.armed, [{ prUrl: PR_URL, taskId: TASK, afterPost: true }], `${mode}: one arm, after the post`);
    const row = out.steps.find((s) => s.step === "automerge.armed");
    assert.equal(row?.fields.lane, "review", `${mode}: ledgered as the review's own arm`);
    assert.equal(row?.fields.head_sha, SHA, mode);
  }
});

test("W1-T17759 criterion 2: a failure, a draft, an owner-merge-only head and a shadow instance arm nothing", async (t) => {
  const failed = await keptReview(t, "discriminate-only", { headProof: "fail" });
  assert.equal(failed.posted, false, "a proof that fails now posts no pass");
  assert.deepEqual(failed.armed, []);
  for (const mode of MODES) {
    const draft = await keptReview(t, mode, { pr: { isDraft: true } });
    assert.deepEqual(draft.armed, [], `${mode}: a draft`);
    const owner = await keptReview(t, mode, { pr: { headRefName: "field-trials/daily-field-note" } });
    assert.deepEqual(owner.armed, [], `${mode}: an owner-merge-only head`);
    const shadow = await keptReview(t, mode, { repoMode: "shadow" });
    assert.deepEqual(shadow.armed, [], `${mode}: a shadow instance`);
  }
});

test("W1-T17759 criterion 3: an arm that throws is logged, and the posted pass stands with no full review", async (t) => {
  for (const mode of MODES) {
    const passed = await keptReview(t, mode);
    const out = await keptReview(t, mode, { armThrows: true });
    assert.equal(out.posted, true, mode);
    assert.equal(out.code, passed.code, `${mode}: the review's result does not change`);
    assert.equal(out.steps.some((s) => s.step === "full-review"), false, `${mode}: a failed arm asks for no second review`);
    assert.match(String(out.steps.find((s) => s.step === "automerge.arm_failed")?.fields.error), /the merge call failed/, mode);
  }
});

/** W1-T17999 — askthebot #172 (2026-12-22): a proof-only re-run failed the refreshed head at 21:13:49Z, and the arm taken
 *  for the head before it merged the PR at 21:14:09Z. A full review withdraws that arm first; these three paths did not. */
test("W1-T17999: a kept verdict that refuses withdraws auto-merge before it posts, on every kept path", async (t) => {
  const FAIL = { ...PASS, state: "failure", summary: "remudero-review: FAIL — 0/1 criteria met",
    criteria: PASS.criteria.map((criterion) => ({ ...criterion, met: false, floorMet: false, proof_exec: "executed_fail" as const })) } as ReviewVerdict;
  for (const mode of MODES) {
    const out = await keptReview(t, mode, mode === "discriminate-only" ? { headProof: "fail" } : { verdict: FAIL });
    const withdrawn = out.calls.findIndex((call) => call.includes(`pr merge ${PR_URL} --disable-auto`));
    const failed = out.calls.findIndex((call) => call.includes("context=remudero-review") && call.includes("state=failure"));
    assert.ok(failed >= 0, `${mode}: the failure is posted\n${out.calls.join("\n")}`);
    assert.ok(withdrawn >= 0 && withdrawn < failed, `${mode}: auto-merge is off before the failure is posted`);
    const row = out.steps.find((s) => s.step === "automerge.disarmed");
    assert.equal(row?.fields.head_sha, SHA, `${mode}: the withdrawal has a row`);
    assert.deepEqual(out.armed, [], mode);
  }
});

test("W1-T17999: a kept pass the guarded post holds withdraws auto-merge too", async (t) => {
  for (const mode of MODES) {
    const out = await keptReview(t, mode, { statuses: '[[{"context":"remudero-review"}]]' });
    assert.equal(out.posted, false, `${mode}: an unreadable status history holds the pass`);
    assert.equal(out.calls.filter((call) => call.includes("--disable-auto")).length, 1, `${mode}\n${out.calls.join("\n")}`);
    assert.deepEqual(out.armed, [], mode);
  }
});

test("W1-T17999: a kept pass withdraws nothing", async (t) => {
  for (const mode of MODES) {
    const out = await keptReview(t, mode);
    assert.equal(out.calls.some((call) => call.includes("--disable-auto")), false, mode);
  }
});

/** W1-T18298 read 13 updates in a week that failed this way: the pass's own arm did not know which review it ran for. */
test("a kept verdict's branch update does not wait on its own review", async (t) => {
  for (const mode of MODES) {
    const own = await keptReview(t, mode, { heldBy: ATTEMPT });
    assert.deepEqual(own.updates, [{ ok: true }], `${mode}: the attempt that posted the verdict holds the head`);
    assert.equal(own.calls.filter((call) => call.includes("/update-branch")).length, 1, mode);
  }
});

test("a kept verdict's branch update still waits on another review", async (t) => {
  for (const mode of MODES) {
    const other = await keptReview(t, mode, { heldBy: "review-PR23093-another" });
    assert.equal(other.updates[0]?.heldByReview, true, mode);
    assert.match(String(other.updates[0]?.error), /run review-PR23093-another/, mode);
    assert.equal(other.calls.some((call) => call.includes("/update-branch")), false, `${mode}: GitHub is not asked`);
  }
});
