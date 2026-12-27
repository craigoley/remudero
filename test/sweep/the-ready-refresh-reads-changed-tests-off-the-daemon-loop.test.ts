/**
 * The ready refresh reads the changed tests of each passed pull request behind main, and the helpers those tests import.
 * Each read was one synchronous `gh` call, and on 2026-12-27 they held the daemon's loop for up to 19.4 s at a time.
 * These tests hold a read open and check that the loop still turns, that few reads run at once, that no path is read
 * twice in a pass, and that the choice is the one the synchronous reads gave.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { reviewInputDigest } from "#src/lib/review.js";
import {
  buildSweepEffects,
  DEFAULT_SWEEP_POLICY,
  openPrsBehindMain,
  runLightPassReadyRefresh,
  runSweep,
  selectLightPassReadyOverlap,
  type ArmedStalledPr,
  type OpenPrView,
  type SweepDeps,
} from "#src/lib/sweep.js";

const NOW = 1_800_000_000_000;
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 };
const CHANGED = "src/lib/changed.ts";
const SUITE = "test/plan/mine.test.ts";
const HELPERS = ["test/helpers/one.ts", "test/helpers/two.ts"];
/** Names the changed file, and imports two helpers that decide whether the test reads it. */
const SUITE_TEXT = `import { one } from "#test/helpers/one.js";\nimport { two } from "#test/helpers/two.js";\nconst files = ["${CHANGED}"];\n`;
/** Spelled apart, so that this file holds no read of the repository's own source. */
const READS_CHANGED = `export const two = () => ${["read", "FileSync"].join("")}("${CHANGED}", "utf8");\n`;
const SOURCES: Record<string, string> = { [SUITE]: SUITE_TEXT, [HELPERS[0]!]: "export const one = 1;\n", [HELPERS[1]!]: READS_CHANGED };

type Read = NonNullable<SweepDeps["readPrFileSource"]>;
type Row = Record<string, unknown>;

const view = (prNumber: number, changedFiles = [SUITE]): OpenPrView => ({
  prNumber, prUrl: `https://github.com/acme/remudero/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `head${prNumber}`,
  reviewState: "success", checksState: "green", mergeState: "clean", mergeable: true, unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: "2027-01-15T07:00:00.000Z", autoMergeArmed: false, changedFiles,
});

function world(prs: readonly OpenPrView[], read: Read, over: Partial<SweepDeps> = {}) {
  const rows: Row[] = [], updated: ArmedStalledPr[] = [], reads: string[] = [];
  const deps = {
    ledgerPath: "/nonexistent-rmd-ready-sources/ledger.ndjson", runId: "SWEEP-READY-SOURCES", now: () => NOW, readLedger: () => [],
    appendLine: (_path: string, row: Row) => { rows.push(row); },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    updateBranch: (pr: ArmedStalledPr) => { updated.push(pr); return "updated" as const; },
    behindMainByPr: new Map(prs.map((pr) => [pr.prNumber, 2])),
    baseChangedFilesByPr: new Map(prs.map((pr) => [pr.prNumber, { files: [CHANGED], truncated: false }])),
    readPrFileSource: ((pr, path) => { reads.push(`${pr.headSha}:${path}`); return read(pr, path); }) as Read,
    ...over,
  } as unknown as SweepDeps;
  return { rows, updated, reads, deps };
}
const loopTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const pathsOf = (pr: OpenPrView, paths: readonly string[]) => paths.map((path) => `${pr.headSha}:${path}`);

test("the sweep reads a changed test's source through the async GitHub reader", async () => {
  const asked: string[] = [];
  let answer!: (file: unknown) => void;
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root: "/nonexistent-rmd-ready-sources" } as Config,
    ledgerPath: "/nonexistent-rmd-ready-sources/ledger.ndjson", runId: "SWEEP-READY-SOURCES",
    plan: { tasks: [], byId: new Map() }, log: () => {}, policy: POLICY,
    readJsonImpl: (args: string[]) => { asked.push(args.join(" ")); return new Promise((resolve) => { answer = resolve; }); },
  } as unknown as Parameters<typeof buildSweepEffects>[0]);
  const pr = view(7001);
  const source = effects.readPrFileSource!(pr, SUITE);
  await loopTurn();
  assert.deepEqual(asked, [`api repos/acme/remudero/contents/${SUITE}?ref=${pr.headSha}`], "the read is open while the loop turns");
  answer({ encoding: "base64", content: Buffer.from(SUITE_TEXT).toString("base64") });
  assert.equal(await source, SUITE_TEXT);
  assert.equal(await effects.readPrFileSource!(pr, SUITE), SUITE_TEXT);
  assert.equal(asked.length, 1, "a source at one head is read once");
});

test("the light pass leaves the loop free while it reads the changed tests, a few at once", async () => {
  const prs = Array.from({ length: 12 }, (_, i) => view(7100 + i));
  const open: Array<() => void> = [];
  let most = 0;
  const f = world(prs, (_pr, path) => new Promise((resolve) => {
    open.push(() => resolve(SOURCES[path]));
    most = Math.max(most, open.length);
  }));
  let done = false;
  const pass = runLightPassReadyRefresh(prs, f.deps, POLICY).finally(() => { done = true; });
  await loopTurn();
  assert.ok(open.length > 0, "the first reads are open and the loop turned");
  while (!done) {
    open.shift()?.();
    await loopTurn();
  }
  assert.equal(await pass, prs[0]!.prNumber);
  assert.ok(most > 1 && most <= 4, `at most four reads are open at once, not ${most}`);
  assert.deepEqual([...f.reads].sort(), prs.flatMap((pr) => pathsOf(pr, [SUITE, ...HELPERS])).sort(), "each path is read once");
});

test("the awaited choice of the light pass, the review-only pass and the full pass is the synchronous one", async () => {
  for (const [label, helper, chosen] of [["a helper reads the file", READS_CHANGED, true], ["no helper reads it", "export const two = 2;\n", false]] as const) {
    const sources = { ...SOURCES, [HELPERS[1]!]: helper };
    const prs = [view(7200), view(7201, ["src/mine.ts"])];
    const f = world(prs, async (_pr, path) => sources[path]);
    const expected = openPrsBehindMain(prs, f.deps.behindMainByPr!, POLICY, new Set(), f.deps.baseChangedFilesByPr,
      { readSource: (_pr, path) => sources[path] });
    assert.deepEqual(expected.map((c) => [c.prNumber, c.updateReason, c.matchingTestFiles]), chosen ? [[7200, "ready-overlap", [SUITE]]] : [], label);

    assert.deepEqual((await selectLightPassReadyOverlap(prs, f.deps, POLICY)).selected, expected, label);
    await runLightPassReadyRefresh(prs, f.deps, POLICY);
    assert.deepEqual(f.updated, expected, `${label}: light pass`);
    const full = world(prs, async (_pr, path) => sources[path], { mergeQueue: () => false });
    await runSweep(prs, full.deps, POLICY);
    assert.deepEqual(full.updated, expected, `${label}: full pass`);
    assert.deepEqual(full.reads, pathsOf(prs[0]!, [SUITE, ...HELPERS]), `${label}: the full pass reads each path once`);
  }
});

test("a changed test that cannot be read is asked for once in a pass and its pull request stays unknown", async () => {
  const pr = view(7300);
  const f = world([pr], async () => undefined, { mergeQueue: () => assert.fail("an unknown pull request is not up for a refresh") });
  await runSweep([pr], f.deps, POLICY);
  assert.deepEqual([f.reads, f.updated], [pathsOf(pr, [SUITE]), []]);

  // An unread helper cannot show that the test leaves the file alone, so the file counts. The helper after it is not read.
  const helper = world([pr], async (_pr, path) => path === SUITE ? SUITE_TEXT : undefined);
  await runLightPassReadyRefresh([pr], helper.deps, POLICY);
  assert.deepEqual(helper.updated.map((c) => c.updateReason), ["ready-overlap"]);
  assert.deepEqual(helper.reads, pathsOf(pr, [SUITE, HELPERS[0]!]));
});

test("the light pass that records a posted pass first chooses again on the sources it already read", async () => {
  const digest = reviewInputDigest("head7400", "Remudero-Task: W1-T7400");
  const pr = { ...view(7400, ["src/mine.ts", SUITE]), reviewInputDigest: digest, priorReviewAttemptsForInput: 0 };
  const row = { task_id: pr.taskId, pr_url: pr.prUrl, head_sha: pr.headSha, review_input_digest: digest, state: "success", capped: false,
    plan_only: false, decision_verdict: { state: "success", criteria: [] } };
  const rows: Row[] = [];
  const f = world([pr], async (_pr, path) => SOURCES[path], {
    readLedger: () => [...rows], appendLine: (_path, line) => { rows.push(line); }, postReview: () => {},
    readReviewEvidenceRecord: (async () => ({ commentId: 7, row })) as unknown as NonNullable<SweepDeps["readReviewEvidenceRecord"]>,
  });
  assert.equal(await runLightPassReadyRefresh([pr], f.deps, POLICY), 7400);
  assert.equal(rows.filter((line) => line.step === "review.posted").length, 1, "control: the pass was recorded, so the choice was made twice");
  assert.deepEqual(f.reads, pathsOf(pr, [SUITE, ...HELPERS]));
});
