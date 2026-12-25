/**
 * W1-T15846 — a review handed a task with no usable `sourcePath` (the lane review's own task carries its
 * head-resolved `design` and no path) finds the record by id in the pinned plan, so its promised follow-ups are
 * still harvested. A source it cannot settle stays unknown.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { judgeReview, observePromisedFollowUps, preparePromisedReviewDecision, reviewDecisionDigest } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T900";
const PROMISE = "bounded heavy READY escalation";
const SHARD = `plan/tasks.d/${TASK}-owner.yaml`;
const criteria = [{ claim: "a real change", proof: "grep: example in src/example.ts" }];
/** The task as the lane review hands it: no path, and the design it resolved at the PR head. */
const laneTask = { id: TASK, design: `Follow-up tasks this record files:\n- ${PROMISE}\n` };

const record = (id: string, promise?: string): string => `- id: ${id}\n  title: record ${id}\n` +
  (promise === undefined ? "" : `  design: |\n    Follow-up tasks this record files:\n    - ${promise}\n`);

/** A real repository: `base` is committed and published as origin/main, `head` is committed on top of it. */
function pinned(t: TestContext, base: Record<string, string>, head: Record<string, string> = {}) {
  const repo = gitRepo();
  t.after(() => repo.cleanup());
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
    repo.git("add", ".");
    repo.git("commit", "--allow-empty", "-m", message);
    return repo.git("rev-parse", "HEAD");
  };
  const baseSha = commit(base, "main");
  repo.git("update-ref", "refs/remotes/origin/main", baseSha);
  const headSha = commit(head, "PR head");
  return { repo, baseSha, args: { diff: "", headSha, headCheckoutDir: repo.dir } };
}

test("review recovers the promise source from the pinned plan when sourcePath is absent", async (t) => {
  // Records that only mention the task, one quoting its id line in prose, are not its record.
  const mentions = `- id: W1-T901\n  title: dependant\n  depends_on: [${TASK}]\n  design: |\n    - id: ${TASK}\n`;
  const { repo, baseSha, args } = pinned(t, { [SHARD]: record(TASK, PROMISE), "plan/tasks.yaml": mentions },
    { [SHARD]: record(TASK, "a promise only the PR head makes") });
  const observed = await observePromisedFollowUps({ ...args, task: laneTask });
  assert.equal(observed.state, "complete", JSON.stringify(observed));
  if (observed.state !== "complete") return;
  assert.equal(observed.baseSha, baseSha);
  assert.deepEqual(observed.promised, [{ path: SHARD, text: PROMISE, taskId: TASK }]);

  // The production path: the prepared decision binds the recovered promise and its judge blocks on it.
  const state = join(repo.dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "ledger.ndjson"), "");
  const input = { headSha: args.headSha, diff: "", report: "a real change", implementationReport: "", acceptance: criteria };
  const prepared = await preparePromisedReviewDecision({ input, headCheckoutDir: repo.dir, task: laneTask,
    ledgerPath: join(state, "ledger.ndjson"), prUrl: "https://github.com/o/r/pull/7" });
  assert.equal(prepared.decisionDigest, reviewDecisionDigest({ ...input,
    promisedFollowUpObservation: { ...observed, harvested: [], harvestCorpusComplete: true } }));
  const verdict = await prepared.judge({ diff: "", report: "a real change", execProof: () => "pass" });
  const unmet = verdict.criteria.find((c) => c.claim === "promised follow-ups reported for harvest");
  assert.equal(unmet?.met, false);
  assert.ok(unmet?.reason.includes(PROMISE), unmet?.reason);

  // A path the observer does not admit is not usable either.
  const unadmitted = await observePromisedFollowUps({ ...args, task: { ...laneTask, sourcePath: "tasks.d/elsewhere.yaml" } });
  assert.equal(unadmitted.state, "complete", JSON.stringify(unadmitted));
  if (unadmitted.state === "complete") assert.deepEqual(unadmitted.promised, observed.promised);
});

test("review refuses ambiguous or unreadable promise task sources", async (t) => {
  const refusal = async (observing: ReturnType<typeof observePromisedFollowUps>, reason: RegExp) => {
    const observed = await observing;
    assert.equal(observed.state, "unknown", JSON.stringify(observed));
    if (observed.state !== "unknown") return observed;
    assert.match(observed.reason, reason);
    assert.equal("promised" in observed, false);
    assert.equal(judgeReview(criteria, { diff: "", report: "a real change", execProof: () => "pass",
      headCheckoutDir: "/unused", promisedFollowUpObservation: observed }).state, "pending");
    return observed;
  };
  const task = laneTask;

  const twice = pinned(t, { [SHARD]: record(TASK, PROMISE), "plan/tasks.yaml": record(TASK) });
  await refusal(observePromisedFollowUps({ ...twice.args, task }), /ambiguous: 2 records named W1-T900/);

  const absent = pinned(t, { "plan/tasks.yaml": record("W1-T901") }, { [SHARD]: record(TASK, PROMISE) });
  const missing = await refusal(observePromisedFollowUps({ ...absent.args, task }), /W1-T900 has no record in the plan/);
  assert.equal(missing.state === "unknown" && missing.cause, "task-shard-absent-at-base");
  // A held design naming no follow-up has nothing a missing record could drop.
  assert.deepEqual(await observePromisedFollowUps({ ...absent.args, task: { id: TASK, design: "write the marker" } }),
    { state: "complete", promised: [], planRecords: [] });
  const noPlan = pinned(t, { "README.md": "no plan here\n" });
  await refusal(observePromisedFollowUps({ ...noPlan.args, task }), /has no record in the plan/);

  const malformed = pinned(t, { [SHARD]: `${record(TASK)}- [unclosed\n` });
  await refusal(observePromisedFollowUps({ ...malformed.args, task }), /at show-task-source reading plan\/tasks\.d\/W1-T900-owner\.yaml: /);

  await refusal(observePromisedFollowUps({ diff: "", headSha: "a".repeat(40), task }), /requires the exact PR-head checkout/);

  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const fake = (grep: () => string) => ({ diff: "", headSha: head, headCheckoutDir: "/never-read", task,
    runGit: async (argv: string[]) => {
      if (argv[0] === "rev-parse") return `${head}\n${base}\n`;
      if (argv[0] === "ls-tree") return Array.from({ length: 257 }, (_, n) => `plan/tasks.d/${n}.yaml`).join("\n");
      if (argv[0] === "grep") return grep();
      throw new Error("unreadable blob");
    } });
  await refusal(observePromisedFollowUps(fake(() => { throw Object.assign(new Error("bad object"), { code: 128 }); })),
    /at grep-task-source reading .*bad object/);
  await refusal(observePromisedFollowUps(fake(() => `${base}:plan/tasks.d/1.yaml\n`)), /unreadable blob/);
  await refusal(observePromisedFollowUps(fake(() => Array.from({ length: 257 }, (_, n) => `${base}:plan/tasks.d/${n}.yaml`).join("\n"))),
    /search exceeds its bounded read limit/);

  await refusal(observePromisedFollowUps({ ...absent.args, task: { ...task, sourcePath: "outside-plan.yaml" } }),
    /at task-source-check reading outside-plan\.yaml: .*pinned plan recovery: task W1-T900 has no record/);
});

test("review keeps a known task source pinned to origin main", async (t) => {
  const { baseSha, args } = pinned(t, { [SHARD]: record(TASK, PROMISE) }, { [SHARD]: record(TASK, "a PR head promise") });
  const observed = await observePromisedFollowUps({ ...args, task: { id: TASK, sourcePath: `origin/main:${SHARD}` } });
  assert.equal(observed.state, "complete", JSON.stringify(observed));
  if (observed.state !== "complete") return;
  assert.equal(observed.baseSha, baseSha);
  assert.deepEqual(observed.promised, [{ path: SHARD, text: PROMISE, taskId: TASK }]);
});

test("an ops-catalog task and a task with no design are never looked up in the core plan", async () => {
  const unread = async (): Promise<string> => { throw new Error("must not be read"); };
  for (const task of [{ ...laneTask, catalog: "ops" as const }, { id: "PR-7" }]) {
    assert.deepEqual(await observePromisedFollowUps({ diff: "", headSha: "a".repeat(40), headCheckoutDir: "/never-read", task, runGit: unread }),
      { state: "complete", promised: [], planRecords: [] });
  }
});
