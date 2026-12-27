/**
 * W1-T15392 — operator ruling 2026-11-30 (the stuck-PR plan's WP5 card): a clean merge of main that leaves the PR's own
 * diff unchanged keeps the passed semantic verdict, and every proof and CI still re-run on the new head. Before it, the
 * 2026-10-13 ruling sent any reached judged path to a full 30 to 90 minute review even with a byte-identical own diff.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveDisposition, mainDeltaReachingReview, reviewDispatchModeFor, reviewModeAfterReach, reviewReuseVerdict, runSweep, type OpenPrView,
  reviewReuseReachReader, type ReviewReuseInputs, type ReviewReuseReach, type SweepDeps,
} from "#src/lib/sweep.js";
import type { Plan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const JUDGED_HEAD = "a".repeat(40);
const inputs = (over: Partial<ReviewReuseInputs> = {}): ReviewReuseInputs => ({
  reviewedOwnDiffDigest: "own-diff:1",
  currentOwnDiffDigest: "own-diff:1",
  reviewedContractDigest: "contract:1",
  currentContractDigest: "contract:1",
  reviewedMergeBaseSha: "b".repeat(40),
  currentMergeBaseSha: "c".repeat(40),
  reviewedHeadSha: JUDGED_HEAD,
  ...over,
});
const reach = (mainChangedFiles: string[], over: Partial<ReviewReuseReach> = {}): ReviewReuseReach => ({
  mainChangedFiles,
  prFiles: ["src/lib/feature.ts", "test/feature.test.ts"],
  proofTargetPaths: ["src/lib/target.ts"],
  proofTestFiles: ["test/feature.test.ts"],
  closure: new Map([["test/feature.test.ts", new Set(["test/feature.test.ts", "src/lib/feature.ts", "src/lib/helper.ts"])]]),
  ...over,
});

test("W1-T15392 criterion 1: a judged path main reached keeps the passed verdict and re-runs its proofs", async () => {
  const mode = reviewReuseVerdict(inputs());
  assert.deepEqual(mode, { kind: "discriminate-only", judgedHeadSha: JUDGED_HEAD }, "a moved merge base with the own diff unchanged");
  // Each way main can reach what the review judged: a PR file, a proof target path, a proof test's import closure.
  for (const path of ["src/lib/feature.ts", "src/lib/target.ts", "src/lib/helper.ts"]) {
    const decided = reviewModeAfterReach(mode, mainDeltaReachingReview(reach([path, "docs/unrelated.md"])));
    assert.deepEqual(decided.mode, mode, `${path}: the prior verdict stands and every proof re-runs, no full review`);
    assert.match(decided.reason, new RegExp(`main changed 1 path\\(s\\) the review judged \\(${path.replaceAll(".", "\\.")}\\)`));
    assert.match(decided.reason, /verdict is kept and every proof re-runs/);
    assert.match(decided.reason, /2026-11-30 ruling/);
  }
  // A green refreshed head dispatches that same discrimination mode, never a plain reuse that would skip the proofs.
  const pr = { ...inputs(), checksState: "green", reviewOrphanedByPush: true } as unknown as OpenPrView;
  assert.deepEqual(reviewDispatchModeFor(pr, "discriminate-only"), mode);

  // End to end: the sweep dispatches the kept verdict, and its sweep.review_reuse_reach row names the reached paths.
  const modes: string[] = [];
  const ledger = writeLedger();
  const refreshed = {
    prNumber: 15392, prUrl: "https://github.com/craigoley/remudero/pull/15392", taskId: "W1-T15392F",
    headRefName: "run-W1-T15392F-1796048146474", reviewState: "none", checksState: "pending",
    checksPendingSince: "2026-11-30T11:55:00Z", lastActivityAt: "2026-11-30T11:55:00Z", unmetCriteria: [], priorStrikes: 0,
    headSha: "e".repeat(40), autoMergeArmed: false, reviewOrphanedByPush: true, priorReviewAttemptsForInput: 0, ...inputs(),
  } as unknown as OpenPrView;
  const deps: SweepDeps = {
    arm: () => assert.fail("never arms"), close: () => assert.fail("never closes"),
    dispatchFix: () => assert.fail("never fixes"), escalate: () => assert.fail("never escalates"),
    postReview: async (_pr, dispatched) => { modes.push(dispatched?.kind ?? "full-review"); },
    readReviewReuseReach: async () => reach(["src/lib/helper.ts", "src/lib/target.ts", "docs/unrelated.md"]),
    ledgerPath: ledger.path, runId: "W1-T15392", now: () => Date.parse("2026-11-30T12:00:00Z"),
  };
  await runSweep([refreshed], deps);
  assert.deepEqual(modes, ["discriminate-only"], "the prior verdict stands and every proof re-runs, no full review");
  const rows = readLedgerLines(ledger.path).filter((line) => line.step === "sweep.review_reuse_reach");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.effective_review_mode, "discriminate-only");
  assert.deepEqual([...(rows[0]!.counted_paths as string[])].sort(), ["src/lib/helper.ts", "src/lib/target.ts"]);
  assert.match(String(rows[0]!.reason), /main changed 2 path\(s\) the review judged .*verdict is kept and every proof re-runs/);

  // The production reader, from a real PR body: each proof resolves through the review's own parser, so a
  // code-span-wrapped whole-file suite outside the PR diff, a wrapped grep target and a wrapped title all count.
  const suite = "test/a-reviewer-that-cannot-see-the-repo-posts-no-verdict.test.ts";
  const body = [
    "## Acceptance",
    "- claim: \"a whole-file suite the PR does not touch\"",
    `  proof: "\`unit test: ${suite}\`"`,
    "- claim: \"a grep target\"",
    "  proof: \"`grep: needle in src/lib/target.ts`\"",
    "- claim: \"a title\"",
    "  proof: \"``unit test: W1-T15392 criterion 2: an own-diff change still gets a full review``\"",
  ].join("\n");
  const asked: string[][] = [];
  const read = reviewReuseReachReader({
    target: { owner: "craigoley", repo: "remudero" },
    plan: { tasks: [] } as unknown as Plan,
    repoRoot: process.cwd(),
    readFacts: () => ({ mainChangedFiles: ["src/lib/review.ts"], prFiles: ["src/lib/feature.ts"], blobFallbackPaths: [] }),
    readTestImportClosure: async (_pr, files) => {
      asked.push([...files]);
      return new Map(files.map((file) => [file, new Set(file === suite ? [file, "src/lib/review.ts"] : [file])]));
    },
  });
  const built = await read({ ...refreshed, body } as OpenPrView, "b".repeat(40), "c".repeat(40));
  assert.deepEqual(built?.proofTargetPaths, ["src/lib/target.ts", suite].sort());
  assert.deepEqual(asked, [[suite, "test/sweep/a-passed-review-carries-over-a-clean-merge-of-main.test.ts"].sort()]);
  assert.deepEqual(mainDeltaReachingReview(built!), { counted: ["src/lib/review.ts"], complete: true },
    "main changing the wrapped suite's import is a reach, so the proofs re-run instead of a plain reuse");
  const viaReader: string[] = [];
  const readerLedger = writeLedger();
  await runSweep([{ ...refreshed, body } as OpenPrView], { ...deps, ledgerPath: readerLedger.path, readReviewReuseReach: read,
    postReview: async (_pr, dispatched) => { viaReader.push(dispatched?.kind ?? "full-review"); } });
  assert.deepEqual(viaReader, ["discriminate-only"]);
  const [readerRow] = readLedgerLines(readerLedger.path).filter((line) => line.step === "sweep.review_reuse_reach");
  assert.deepEqual(readerRow?.counted_paths, ["src/lib/review.ts"]);

  // A proof may name its target `./src/...`; GitHub compare names `src/...`. A dot-prefixed grep target and suite path
  // still reach, so the proofs re-run instead of a plain reuse that skips them.
  const dotted = reviewReuseReachReader({
    target: { owner: "craigoley", repo: "remudero" },
    plan: { tasks: [] } as unknown as Plan,
    repoRoot: process.cwd(),
    readFacts: () => ({ mainChangedFiles: ["src/lib/review.ts", "src/lib/target.ts"], prFiles: ["src/lib/feature.ts"], blobFallbackPaths: [] }),
    readTestImportClosure: async (_pr, files) => new Map(files.map((file) => [file, new Set([file])])),
  });
  const dottedBody = [
    "## Acceptance",
    "- claim: \"a dot-prefixed grep target\"",
    "  proof: \"grep: needle in ./src/lib/review.ts\"",
    "- claim: \"a dot-prefixed suite\"",
    `  proof: "unit test: ./${suite}"`,
    "- claim: \"a redundant segment\"",
    "  proof: \"grep: needle in src/lib/../lib/target.ts\"",
  ].join("\n");
  const dottedBuilt = await dotted({ ...refreshed, body: dottedBody } as OpenPrView, "b".repeat(40), "c".repeat(40));
  assert.deepEqual(dottedBuilt?.proofTargetPaths, ["src/lib/review.ts", "src/lib/target.ts", suite].sort(),
    "every proof target compares in the repo-relative form GitHub compare uses");
  assert.deepEqual(mainDeltaReachingReview(dottedBuilt!), { counted: ["src/lib/review.ts", "src/lib/target.ts"], complete: true },
    "THE CLAIM: a ./-prefixed grep target main changed is a reach, never counted_paths=[]");

  // Every operand the review's own parser resolves counts: a cited suite that moved (the review's basename fallback
  // runs the moved file), each file of a fenced multi-file grep, and every path under a grepped directory.
  const movedSuite = "test/an-old-home/a-reviewer-that-cannot-see-the-repo-posts-no-verdict.test.ts";
  const operandsBody = [
    "## Acceptance",
    "- claim: \"a grep citing a suite that moved\"",
    `  proof: "grep: needle in ${movedSuite}"`,
    "- claim: \"a fenced grep over two files\"",
    "  proof: \"`grep -n needle src/lib/review.ts src/lib/sweep.ts`\"",
    "- claim: \"a fenced grep over a directory\"",
    "  proof: \"`grep -rn needle src/cli/`\"",
  ].join("\n");
  const operandReach = (mainChangedFiles: string[]) => reviewReuseReachReader({
    target: { owner: "craigoley", repo: "remudero" },
    plan: { tasks: [] } as unknown as Plan,
    repoRoot: process.cwd(),
    readFacts: () => ({ mainChangedFiles, prFiles: ["src/lib/feature.ts"], blobFallbackPaths: [] }),
    readTestImportClosure: async (_pr, files) => new Map(files.map((file) => [file, new Set([file])])),
  })({ ...refreshed, body: operandsBody } as OpenPrView, "b".repeat(40), "c".repeat(40));
  for (const changed of [suite, "src/lib/sweep.ts", "src/lib/review.ts", "src/cli/commands/sweep.ts"]) {
    const built = await operandReach([changed, "docs/unrelated.md"]);
    assert.deepEqual(mainDeltaReachingReview(built!), { counted: [changed], complete: true },
      `THE CLAIM: main changing ${changed} reaches a proof operand, so the proofs re-run`);
  }
  assert.ok((await operandReach([]))!.proofTargetPaths.includes(movedSuite), "the cited path counts beside the resolved one");
  const unresolved = await reviewReuseReachReader({
    target: { owner: "craigoley", repo: "remudero" },
    plan: { tasks: [] } as unknown as Plan,
    repoRoot: process.cwd(),
    readFacts: () => ({ mainChangedFiles: ["docs/unrelated.md"], prFiles: [], blobFallbackPaths: [] }),
    readTestImportClosure: async (_pr, files) => new Map(files.map((file) => [file, new Set([file])])),
  })({ ...refreshed, body: "## Acceptance\n- claim: \"a suite nowhere\"\n  proof: \"grep: needle in test/nowhere/no-such-suite.test.ts\"" } as OpenPrView,
    "b".repeat(40), "c".repeat(40));
  assert.deepEqual(mainDeltaReachingReview(unresolved!), { counted: [], complete: false },
    "a citation no tree resolves is incomplete, so the proofs still re-run");
  const ownSuite = await reviewReuseReachReader({
    target: { owner: "craigoley", repo: "remudero" },
    plan: { tasks: [] } as unknown as Plan,
    repoRoot: process.cwd(),
    readFacts: () => ({ mainChangedFiles: ["docs/unrelated.md"], prFiles: ["test/nowhere/no-such-suite.test.ts"], blobFallbackPaths: [] }),
    readTestImportClosure: async (_pr, files) => new Map(files.map((file) => [file, new Set([file])])),
  })({ ...refreshed, body: "## Acceptance\n- claim: \"the PR's own new suite\"\n  proof: \"grep: needle in test/nowhere/no-such-suite.test.ts\"" } as OpenPrView,
    "b".repeat(40), "c".repeat(40));
  assert.deepEqual(mainDeltaReachingReview(ownSuite!), { counted: [], complete: true },
    "a suite the PR itself adds resolves in the PR, so an unreached main delta still reuses the verdict");
});

test("W1-T15392 criterion 2: an own-diff change still gets a full review", () => {
  assert.deepEqual(reviewReuseVerdict(inputs({ currentOwnDiffDigest: "own-diff:2" })), { kind: "full-review" });
  assert.deepEqual(reviewReuseVerdict(inputs({ currentContractDigest: "contract:2" })), { kind: "full-review" });
  for (const key of Object.keys(inputs()) as (keyof ReviewReuseInputs)[]) {
    assert.deepEqual(reviewReuseVerdict(inputs({ [key]: undefined })), { kind: "full-review" }, `unreadable ${key}`);
  }
  const mode = { kind: "discriminate-only" as const, judgedHeadSha: JUDGED_HEAD };
  assert.deepEqual(reviewModeAfterReach(mode, undefined).mode, mode, "an unread reach never upgrades to reuse");
  assert.deepEqual(reviewModeAfterReach(mode, mainDeltaReachingReview(reach(["docs/x.md"], { closure: undefined }))).mode, mode,
    "an incomplete reach never upgrades to reuse");
  assert.deepEqual(reviewModeAfterReach({ kind: "full-review" }, mainDeltaReachingReview(reach(["src/lib/feature.ts"]))).mode,
    { kind: "full-review" }, "a full review stays a full review");
});

/** A passed head after the arm refreshed it: the push orphaned its review, and CI has finished on the new head. */
const refreshedHead = (over: Record<string, unknown>): OpenPrView => ({
  prNumber: 17798, prUrl: "https://github.com/craigoley/remudero/pull/17798", taskId: "W1-T17798F",
  headRefName: "run-W1-T17798F-1796048146474", reviewState: "none", checksState: "green", checksPendingSince: undefined,
  lastActivityAt: "2026-12-22T01:55:00Z", unmetCriteria: [], priorStrikes: 0, headSha: "e".repeat(40), autoMergeArmed: false,
  reviewOrphanedByPush: true, priorReviewAttemptsForInput: 0, ...inputs(), ...over,
}) as unknown as OpenPrView;
const REFRESHED_AT = Date.parse("2026-12-22T02:00:00Z");
const routeOf = (pr: OpenPrView) => deriveDisposition(pr, undefined, REFRESHED_AT).disposition;

test("W1-T17798 criterion 3: invariant:changed-diff-is-reviewed-again — a refresh that changed the pull request's own diff drops the pass and asks a full review", () => {
  const kept = refreshedHead({});
  assert.equal(routeOf(kept), "discriminate-only", "positive control: the same diff keeps the pass and re-runs every proof");
  const changed = refreshedHead({ currentOwnDiffDigest: "own-diff:2" });
  assert.equal(routeOf(changed), "post-review");
  assert.deepEqual(reviewDispatchModeFor(changed, "post-review"), { kind: "full-review" });
});

test("W1-T17798 criterion 4: invariant:red-refresh-is-fixed — a passed head whose refresh turns CI red goes to the fix lane and not back to a review", () => {
  const red = refreshedHead({ checksState: "red", failingChecks: ["ci-gate"] });
  assert.equal(routeOf(red), "blocked-fixable");
});
