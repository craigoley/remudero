import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { judgeReview, observePromisedFollowUps } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "wt-sbx-12";
const SHARD = `plan/tasks.d/${TASK}.yaml`;
const record = (promise: string): string => [
  `- id: ${TASK}`,
  "  title: a generated subject",
  "  design: |",
  "    Follow-up tasks this record files:",
  `    - ${promise}`,
  "",
].join("\n");

/** origin/main holds `base` as the task's shard (none when undefined); the PR head holds `head` (none when both are undefined). */
function fixture(t: TestContext, base: string | undefined, head: string | undefined) {
  const repo = gitRepo();
  t.after(() => repo.cleanup());
  mkdirSync(join(repo.dir, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, "README.md"), "base\n");
  if (base !== undefined) writeFileSync(join(repo.dir, SHARD), base);
  repo.git("add", "."); repo.git("commit", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  repo.git("switch", "-c", "pr-head");
  mkdirSync(join(repo.dir, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, head === undefined ? "README.md" : SHARD), head ?? "head\n");
  repo.git("add", "."); repo.git("commit", "-m", "head");
  const headSha = repo.git("rev-parse", "HEAD");
  return { diff: "", headSha, headCheckoutDir: repo.dir, task: { id: TASK, sourcePath: SHARD } };
}

const texts = (observed: Awaited<ReturnType<typeof observePromisedFollowUps>>): string[] => {
  assert.equal(observed.state, "complete", JSON.stringify(observed));
  return observed.state === "complete" ? observed.promised.map(promise => promise.text) : [];
};

test("synthetic task head shard reads promise list from head", async t => {
  const observed = await observePromisedFollowUps(fixture(t, undefined, record("the head promise")));
  assert.deepEqual(texts(observed), ["the head promise"]);
});

test("absent shard at both base and head yields empty promise list", async t => {
  const observed = await observePromisedFollowUps(fixture(t, undefined, undefined));
  assert.deepEqual(observed, { state: "complete", promised: [], planRecords: [] });
});

test("head-only shard unreported promise fails judgeReview", async t => {
  const observed = await observePromisedFollowUps(fixture(t, undefined, record("the head promise")));
  const verdict = judgeReview([{ claim: "a real change", proof: "grep: example in src/example.ts" }], {
    diff: "", report: "a real change", implementationReport: "", headCheckoutDir: "/unused",
    execProof: () => "pass", promisedFollowUpObservation: observed });
  assert.equal(verdict.state, "failure");
  const owed = verdict.criteria.find(c => c.claim === "promised follow-ups reported for harvest");
  assert.equal(owed?.met, false);
  assert.match(owed?.reason ?? "", /the head promise/);
});

test("present shard observed from origin/main unchanged", async t => {
  const observed = await observePromisedFollowUps(fixture(t, record("the main promise"), record("the head promise")));
  assert.deepEqual(texts(observed), ["the main promise"]);
});
