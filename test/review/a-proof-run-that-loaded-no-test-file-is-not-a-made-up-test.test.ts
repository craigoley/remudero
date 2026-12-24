// 2026-12-22 21:13Z: a review failed a pull request because "0 tests matched" two tests that its own CI ran and that a
// review of the same code matched five minutes earlier. Vitest prints the plan `1..0` and exits 1 when it cannot start.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  execWhitelistedProof, execWhitelistedProofAsync, judgeReview, judgeReviewAsync, parseWhitelistedProof,
  type AsyncProofSpawner, type ProofExecutor, type ReviewVerdict,
} from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TARGET = { owner: "craigoley", repo: "remudero-console" };
const FILE = "tests/unit/timeline.test.ts";
const TITLE = "timeline-keeps-its-order";
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n";

/** What Vitest 5.1.2 prints when the package its test environment needs is missing: an empty plan and exit 1. */
const START_ERROR = "Error: Failed to load environment \"happy-dom\"\n    at loadEnvironment (vitest/dist/worker.js:41:11)";
const cannotStart = () => Object.assign(new Error("exit 1"), { status: 1, stdout: "TAP version 13\n1..0\n", stderr: `${START_ERROR}\n` });
const PASSED = `TAP version 13\n1..1\nok 1 - ${FILE} # time=9ms {\n    1..1\n    ok 1 - ${TITLE} # time=1ms\n}\n`;
/** The file loaded and its one test has another name, so the filter skipped it. */
const LOADED_NO_MATCH = `TAP version 13\n1..1\nok 1 - ${FILE} # time=9ms {\n    1..1\n    ok 1 - another title # SKIP\n}\n`;

function checkout(t: TestContext): string {
  const { dir } = ownedFixtureDir(t, "no-test-file-loaded");
  mkdirSync(join(dir, "tests", "unit"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "vitest"), { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}\n");
  writeFileSync(join(dir, "node_modules", "vitest", "vitest.mjs"), "// fixture\n");
  writeFileSync(join(dir, FILE), `import { test } from "vitest";\ntest("${TITLE}", () => {});\n`);
  return dir;
}

const parsed = (title = TITLE) => {
  const proof = parseWhitelistedProof(`unit test: ${title}`, TARGET);
  assert.ok(proof);
  return proof;
};

/** Each queued answer is one run of the child. */
function runner(...answers: Array<string | Error>) {
  const state = { runs: 0, refreshes: 0 };
  const next = (): string => {
    const answer = answers[Math.min(state.runs++, answers.length - 1)]!;
    if (typeof answer !== "string") throw answer;
    return answer;
  };
  const deps = { preflightBrowsers: () => {}, refreshToolchain: () => { state.refreshes++; } };
  const spawn: AsyncProofSpawner = async () => next();
  return { state, next, deps, spawn };
}

const evidence = (dir: string) => ({ diff: DIFF, report: "the order holds", headCheckoutDir: dir, target: TARGET });
const criteria = (title = TITLE) => [{ claim: "the order holds", proof: `unit test: ${title}` }];

/** The live review path: the async executor, its memo and replay, then the judge. */
async function review(dir: string, r: ReturnType<typeof runner>, title = TITLE): Promise<ReviewVerdict> {
  return judgeReviewAsync(criteria(title), { ...evidence(dir),
    asyncExecProof: (proof, cwd) => execWhitelistedProofAsync(proof, cwd, 1000, r.spawn, r.deps) });
}

test("W1-T18000 criterion 1: a run that loaded no test file is cannot-evaluate", async (t) => {
  const dir = checkout(t);
  const r = runner(cannotStart());
  const verdict = await review(dir, r);
  const [graded] = verdict.criteria;
  assert.equal(graded?.proof_exec, "cannot_evaluate");
  assert.equal(graded?.proof_skip, "cannot-load");
  assert.equal(graded?.met, false, "it is never credited as a pass");
  assert.equal(verdict.state, "pending");
  assert.doesNotMatch(String(graded?.reason), /test theater|does not exist/);
  assert.match(String(graded?.loadError), /loaded no test file/);

  // The synchronous judge, where one memo answers two criteria that share the proof.
  const sync: ProofExecutor = (proof, cwd) => execWhitelistedProof(proof, cwd, 1000, () => { throw cannotStart(); }, r.deps);
  const both = judgeReview([...criteria(), { claim: "the order holds twice", proof: `unit test: ${TITLE}` }], { ...evidence(dir), execProof: sync });
  assert.deepEqual(both.criteria.map((c) => c.proof_exec), ["cannot_evaluate", "cannot_evaluate"]);
  assert.equal(both.state, "pending");
});

test("W1-T18000 criterion 2: the toolchain is refreshed once and the second run decides", async (t) => {
  const dir = checkout(t);
  const healed = runner(cannotStart(), PASSED);
  const proof = parsed();
  assert.equal(await execWhitelistedProofAsync(proof, dir, 1000, healed.spawn, healed.deps), "pass");
  assert.deepEqual(healed.state, { runs: 2, refreshes: 1 });
  assert.equal(proof.loadError, undefined, "the first run's error does not outlive the run that replaced it");
  assert.equal(proof.loadRerun, "ran");
  assert.equal((await review(dir, runner(cannotStart(), PASSED))).criteria[0]?.proof_exec, "executed_pass");

  const broken = runner(cannotStart());
  assert.equal(await execWhitelistedProofAsync(parsed(), dir, 1000, broken.spawn, broken.deps), "no-match");
  assert.deepEqual(broken.state, { runs: 2, refreshes: 1 }, "never a third run");

  // The second run loads the file and finds no such test: that is the proof's own miss again.
  const missing = await review(dir, runner(cannotStart(), LOADED_NO_MATCH));
  assert.equal(missing.criteria[0]?.proof_exec, "executed_fail");
});

test("W1-T18000 criterion 3: a zero match keeps the end of its own output", async (t) => {
  const dir = checkout(t);
  const held = await review(dir, runner(cannotStart()));
  assert.match(String(held.criteria[0]?.failureTail), /1\.\.0/);
  assert.match(String(held.criteria[0]?.failureTail), /Failed to load environment "happy-dom"/, "standard error is kept too");

  const failed = await review(dir, runner(LOADED_NO_MATCH));
  assert.equal(failed.criteria[0]?.proof_exec, "executed_fail");
  assert.match(String(failed.criteria[0]?.failureTail), /another title # SKIP/);

  // A title that reads as prose is not a failure, and its record keeps the output as well.
  const prose = "open the timeline, scroll to its end, and the events keep their order";
  writeFileSync(join(dir, FILE), `import { test } from "vitest";\ntest("${TITLE}", () => {}); // ${prose}\n`);
  const narrated = await review(dir, runner(LOADED_NO_MATCH), prose);
  assert.equal(narrated.criteria[0]?.proof_skip, "prose-no-match");
  assert.match(String(narrated.criteria[0]?.failureTail), /another title # SKIP/);
});

test("W1-T18000 criterion 4: a title no file holds still fails", async (t) => {
  const dir = checkout(t);
  const invented = runner(cannotStart());
  const verdict = await review(dir, invented, "timeline-that-was-never-written");
  assert.equal(verdict.criteria[0]?.proof_exec, "executed_fail");
  assert.match(String(verdict.criteria[0]?.reason), /test theater/);
  assert.equal(verdict.state, "failure");
  assert.equal(invented.state.runs, 0, "no file can hold it, so nothing is run or refreshed");

  const loaded = runner(LOADED_NO_MATCH);
  const wrong = await review(dir, loaded);
  assert.equal(wrong.criteria[0]?.proof_exec, "executed_fail");
  assert.equal(wrong.state, "failure");
  assert.deepEqual(loaded.state, { runs: 1, refreshes: 0 });
});
