import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewInputDigest } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, POSTED_PASS_READ_MAX_MS, runLightPassReadyRefresh, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

// Core #23325, 2026-12-23: a pass posted by hand stood on GitHub, and the light pass updated the branch at 03:21:26Z because
// main had changed one of its files. The pass was read and recorded at 03:23:38Z, for a head that no longer existed.

type Row = Record<string, unknown>;
type Read = NonNullable<SweepDeps["readReviewEvidenceRecord"]>;
const PR = 23325, HEAD = "a".repeat(40), TASK = "W1-T918108", URL = `https://github.com/acme/remudero/pull/${PR}`;
const DIGEST = reviewInputDigest(HEAD, `Remudero-Task: ${TASK}`);
const FILES = ["src/mine.ts", "test/mine.test.ts"];

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, reviewInputDigest: DIGEST,
  reviewState: "success", checksState: "green", mergeState: "clean", mergeable: true, mergeableState: "clean", priorReviewAttemptsForInput: 0,
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(Date.now() - 60_000).toISOString(), autoMergeArmed: false, changedFiles: FILES, ...over });
const record = { commentId: 7, row: { task_id: TASK, pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, state: "success", capped: false,
  plan_only: false, decision_verdict: { state: "success", criteria: [] } } } as unknown as Awaited<ReturnType<Read>>;

function fixture(read: Read, base: string[] = ["src/mine.ts"]) {
  const rows: Row[] = [], updated: number[] = [], reads: number[] = [];
  const deps = { ledgerPath: `/unused/w1-t18108-${Math.random()}`, runId: "T18108", readLedger: () => [...rows],
    appendLine: (_path: string, row: Row) => { rows.push({ ts: new Date().toISOString(), ...row }); },
    updateBranch: async (pr: { prNumber: number }) => { updated.push(pr.prNumber); return "updated"; },
    behindMainByPr: new Map([[PR, 1]]), baseChangedFilesByPr: new Map([[PR, { files: base, truncated: false }]]), readPrFileSource: () => "export {};",
    readReviewEvidenceRecord: ((...args: Parameters<Read>) => { reads.push(PR); return read(...args); }) as Read,
    postReview: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {}, readLedgerUnion: () => ({ complete: false, lines: [] }),
  } as unknown as SweepDeps;
  const refresh = (pr = view(), maxMs?: number) => runLightPassReadyRefresh([pr], deps, DEFAULT_SWEEP_POLICY, undefined, maxMs);
  const attempted = () => rows.find((row) => row.step === "sweep.update_branch.attempted");
  return { rows, updated, reads, deps, refresh, attempted };
}

test("W1-T18108 criterion 1: the light pass records a pass that stands on GitHub before it decides to refresh that head", async () => {
  const f = fixture(async () => record);
  assert.equal(await f.refresh(), undefined);
  assert.deepEqual(f.updated, [], "the passed head keeps its pass");
  assert.equal(f.rows.filter((row) => row.step === "review.posted" && row.review_source === "github-comment").length, 1);
  const other = fixture(async () => record, ["src/mine.ts", ".github/workflows/ci.yml"]);
  await other.refresh();
  assert.deepEqual(other.updated, [PR], "another cause still refreshes the recorded head");
});

test("W1-T18108 criterion 2: a record that is refused, a read that fails and a read that is late each let the refresh go ahead, and its row says why", async () => {
  const refused = fixture(async (_pr, _json, reject) => { reject?.("the comment's author is no administrator"); return undefined; });
  await refused.refresh();
  assert.deepEqual(refused.updated, [PR]);
  assert.equal(refused.attempted()?.posted_pass_unrecorded, "the comment's author is no administrator");
  assert.equal(refused.rows.some((row) => row.step === "review.posted"), false, "who may post a pass is unchanged");

  const failed = fixture(async () => { throw new Error("HTTP 502"); });
  await failed.refresh();
  assert.deepEqual(failed.updated, [PR]);
  assert.match(String(failed.attempted()?.posted_pass_unrecorded), /failed: HTTP 502/);

  let finish!: () => void;
  const late = fixture(() => new Promise((resolve) => { finish = () => resolve(record); }));
  await late.refresh(view(), 20);
  assert.deepEqual(late.updated, [PR]);
  assert.match(String(late.attempted()?.posted_pass_unrecorded), /took longer than 0\.02 s/);
  finish();
  assert.ok(POSTED_PASS_READ_MAX_MS <= 60_000, "the wait is shorter than one light pass's list deadline");
});

test("W1-T18108 criterion 3: a head with a recorded pass costs no read, and neither does one that is not up for a refresh", async () => {
  const recorded = fixture(async () => record);
  recorded.rows.push({ ts: new Date().toISOString(), step: "review.posted", run_id: "review", ...record!.row });
  await recorded.refresh();
  assert.deepEqual([recorded.reads, recorded.updated], [[], []]);
  const untouched = fixture(async () => record, ["src/theirs.ts"]);
  await untouched.refresh();
  assert.deepEqual([untouched.reads, untouched.updated], [[], []]);
});

test("W1-T18108 criterion 4: the full sweep's refresh slot sees a pass the same sweep recorded", async () => {
  const f = fixture(async () => record);
  await runSweep([view()], f.deps, DEFAULT_SWEEP_POLICY);
  assert.equal(f.rows.filter((row) => row.step === "review.posted").length, 1, JSON.stringify(f.rows, null, 1));
  assert.deepEqual(f.updated, []);
});
