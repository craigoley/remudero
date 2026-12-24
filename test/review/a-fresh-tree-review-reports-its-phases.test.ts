/**
 * W1-T17843: a review that runs from a fresh tree reports its phases to the daemon.
 *
 * A review child whose reviewer code is behind main runs the review in a second process, from a fresh tree. That process
 * had no way to hand its phase back, so the daemon counted the review as CPU work until the process ended: through the
 * model wait and after its verdict posted. Each test drives the production gate, runner and spawn with a real process.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

import { REVIEW_EXIT_CAUSE_FLAG, reviewPhaseFileFor } from "#src/cli/commands/review.js";
import { runDetachedReview } from "#src/lib/run-child.js";
import { childReviewPhaseCounts, childWorkCount, registerChildWork, resetChildWork, settleChildWork } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import {
  buildFreshTreeReviewRunner, buildReviewerCodeFreshnessGate, reviewCommand, spawnRmdReviewForFreshTree,
} from "#test/helpers/run-task-test.js";

const MAIN_SHA = "b".repeat(40);
const HEAD = "c".repeat(40);
const STALE = { status: "stale" as const, codeSha: "a".repeat(12), originMainSha: MAIN_SHA, changedPaths: ["src/lib/review.ts"] };
const RUN_ID = "review-PR7-1";

async function eventually(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail(`never reached: ${what}`);
}

/** A run child's review over a stale reading. Its fresh-tree process writes what `write` names and ends on `finish`. */
function startFreshTreeReview() {
  resetChildWork();
  const root = makeTempDir("fresh-tree-phase");
  const tree = join(root, `reviewer-${MAIN_SHA.slice(0, 12)}`);
  mkdirSync(join(tree, "bin"), { recursive: true });
  writeFileSync(join(tree, "bin", "rmd"), [
    "#!/usr/bin/env bash",
    'file=""; prev=""',
    `for arg in "$@"; do if [ "$prev" = "${REVIEW_EXIT_CAUSE_FLAG}" ]; then file="$arg"; fi; prev="$arg"; done`,
    `printf '%s' "$file" > ${JSON.stringify(join(root, "exit-file.tmp"))}`,
    `mv ${JSON.stringify(join(root, "exit-file.tmp"))} ${JSON.stringify(join(root, "exit-file"))}`,
    `while [ ! -e ${JSON.stringify(join(root, "finish"))} ]; do sleep 0.05; done`,
  ].join("\n"));
  chmodSync(join(tree, "bin", "rmd"), 0o755);
  const runner = buildFreshTreeReviewRunner("/repo", {
    git: () => "", addWorktree: () => {}, inspectExistingWorktree: () => "reusable", prepareWorktree: () => true,
    withWorktreeLease: async (_tree, action) => action(), spawnReview: spawnRmdReviewForFreshTree, worktreeRoot: root,
  });
  const gate = buildReviewerCodeFreshnessGate(() => STALE, () => {},
    async () => assert.fail("a stale reviewer must not judge in its own process"), runner);
  let phase = "review";
  const seen: string[] = [];
  registerChildWork({ runId: RUN_ID, taskId: "W1-T1", kind: "review", prNumber: 7, headSha: HEAD, readPhase: () => phase });
  const done = runDetachedReview({ kind: "review", prNumber: 7, headSha: HEAD }, {
    runId: RUN_ID, taskId: "W1-T1", onPhase: (next) => { seen.push(next); phase = `review:${next}`; },
  }, (prArg, rest, opts) => gate.call(prArg, rest, opts)).finally(() => { settleChildWork(RUN_ID); });
  const exitFile = (): string => readFileSync(join(root, "exit-file"), "utf8");
  return {
    seen, done,
    started: () => eventually(() => existsSync(join(root, "exit-file")), "the fresh-tree process started"),
    write: (text: string) => { writeFileSync(reviewPhaseFileFor(exitFile()), text); },
    finish: async () => {
      writeFileSync(join(root, "finish"), "");
      await done;
      resetChildWork();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("W1-T17843 criterion 1: a fresh-tree review that waits on its judge leaves the CPU count", async () => {
  const review = startFreshTreeReview();
  try {
    await review.started();
    assert.deepEqual(childReviewPhaseCounts(), { cpu: 1, provider: 0 }, "before its first phase it counts as CPU work");
    review.write("proofs\n");
    await eventually(() => review.seen.includes("proofs"), "the proofs phase");
    assert.deepEqual(childReviewPhaseCounts(), { cpu: 1, provider: 0 });
    review.write("judge\n");
    await eventually(() => childReviewPhaseCounts().provider === 1, "the judge phase");
    assert.deepEqual(childReviewPhaseCounts(), { cpu: 0, provider: 1 });
  } finally { await review.finish(); }
});

test("W1-T17843 criterion 2: a fresh-tree review frees its slot when its verdict posts, and stays counted as a running child", async () => {
  const review = startFreshTreeReview();
  try {
    await review.started();
    assert.equal(childWorkCount("review"), 1);
    review.write("posted\n");
    await eventually(() => childWorkCount("review") === 0, "the slot released at the post");
    assert.deepEqual(childReviewPhaseCounts(), { cpu: 0, provider: 0 });
    assert.equal(childWorkCount(), 1, "the process still runs, so every count of running children keeps it");
  } finally { await review.finish(); }
  assert.equal(childWorkCount(), 0);
});

test("W1-T17843 criterion 2: a phase written just before the exit is still read", async () => {
  const review = startFreshTreeReview();
  await review.started();
  review.write("posted\n");
  await review.finish();
  assert.deepEqual(review.seen, ["posted"]);
});

test("W1-T17843 criterion 3: a partial or foreign phase line never frees a slot", async () => {
  const review = startFreshTreeReview();
  try {
    await review.started();
    for (const text of ["posted", "", "posted\nposted\n", "Posted\n", "../posted\n"]) {
      review.write(text);
      await delay(300);
      assert.deepEqual(review.seen, [], `read as no phase: ${JSON.stringify(text)}`);
    }
    assert.equal(childWorkCount("review"), 1);
    review.write(`plan-only:${HEAD}:setup\n`);
    await eventually(() => review.seen.length === 1, "the plan lane's own phase form");
    assert.deepEqual(review.seen, [`plan-only:${HEAD}:setup`]);
  } finally { await review.finish(); }
});

const pull = {
  number: 7, state: "open", html_url: "https://github.com/craigoley/remudero/pull/7",
  head: { sha: HEAD, ref: "feature-branch" }, body: "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n",
};

/** The production review command with GitHub and the reviewer replaced; its review reports `judge`, then `posted`. */
async function runCommand(rest: string[], onPhase?: (phase: string) => void): Promise<{ code: number; handed: boolean }> {
  const root = makeTempDir("fresh-tree-phase-command");
  let handed = false;
  try {
    const code = await reviewCommand("7", ["--repo", "craigoley/remudero", ...rest], {
      ...(onPhase === undefined ? {} : { onPhase }),
      fetchView: () => pull,
      loadConfig: () => ({ root, installRoot: root, claudeBin: "/bin/true" }),
      fetchHead: () => {},
      postReviewPending: async () => ({ posted: true }),
      postStatus: async () => ({ posted: true }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
      runReview: async (args: { onPhase?: (phase: string) => void }) => {
        handed = args.onPhase !== undefined;
        args.onPhase?.("judge");
        args.onPhase?.("posted");
        return {
          state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [], testTheater: false,
          summary: "fixture review complete", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
        };
      },
    } as never);
    return { code, handed };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T17843 criterion 4: the review command writes its phase beside the exit cause file its parent named", async () => {
  const dir = makeTempDir("fresh-tree-phase-file");
  try {
    const exitFile = join(dir, "cause");
    assert.deepEqual(await runCommand([REVIEW_EXIT_CAUSE_FLAG, exitFile]), { code: 0, handed: true });
    assert.equal(readFileSync(reviewPhaseFileFor(exitFile), "utf8"), "posted\n");
    const observed: string[] = [];
    rmSync(reviewPhaseFileFor(exitFile));
    await runCommand([REVIEW_EXIT_CAUSE_FLAG, exitFile], (phase) => { observed.push(phase); });
    assert.deepEqual(observed, ["judge", "posted"], "a caller's own observer keeps its phases");
    assert.equal(existsSync(reviewPhaseFileFor(exitFile)), false);
    assert.equal((await runCommand([])).handed, false, "with no parent file the review has no writer");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("W1-T17843 criterion 4: a phase that cannot be written is reported and leaves the verdict as it was", async (t) => {
  const errors: string[] = [];
  t.mock.method(console, "error", (line: unknown) => { errors.push(String(line)); });
  const missing = join(makeTempDir("fresh-tree-phase-missing"), "gone", "cause");
  assert.equal((await runCommand([REVIEW_EXIT_CAUSE_FLAG, missing])).code, 0);
  assert.equal(errors.filter((line) => /^rmd review: phase (judge|posted) was not written: /.test(line)).length, 2);
});
