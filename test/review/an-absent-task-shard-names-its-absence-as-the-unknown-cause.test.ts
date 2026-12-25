import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeReview, observePromisedFollowUps } from "#src/lib/review.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const shard = "plan/tasks.d/W1-T15688.yaml";
const gitCalls: string[][] = [];
const runGit = async (argv: string[]): Promise<string> => {
  gitCalls.push(argv);
  if (argv[0] === "rev-parse") return `${HEAD}\n${BASE}\n`;
  if (argv[0] === "ls-tree") return "";
  const error = new Error(`fatal: path '${shard}' does not exist in '${BASE}'`);
  throw error;
};
const args = { diff: "", headSha: HEAD, headCheckoutDir: "/never-read", task: { id: "W1-T15688", sourcePath: shard }, runGit };
const criteria = [{ claim: "a real change", proof: "grep: example in src/example.ts" }];

test("W1-T15688 criterion 1: an absent task shard names its absence as the unknown cause", async () => {
  gitCalls.length = 0;
  const observed = await observePromisedFollowUps(args);
  assert.equal(observed.state, "unknown");
  if (observed.state !== "unknown") return;
  assert.equal(observed.cause, "task-shard-absent-at-base");
  assert.ok(observed.reason.includes(shard), observed.reason);
  assert.deepEqual(gitCalls.find(c => c[0] === "ls-tree"), ["ls-tree", "--name-only", BASE, "--", shard]);
  assert.equal(gitCalls.some(c => c[0] === "show"), false, "the shard is never read once it is absent at the base");
});

test("W1-T15688 criterion 2: an absent task shard's verdict keeps the cause beside its read error", async () => {
  const observed = await observePromisedFollowUps(args);
  const verdict = judgeReview(criteria, { diff: "", report: "a real change", implementationReport: "", headCheckoutDir: "/unused",
    execProof: () => "pass", promisedFollowUpObservation: observed });
  const claim = verdict.criteria.find(c => c.claim === "promised follow-ups reported for harvest");
  assert.equal(claim?.met, false);
  assert.equal(claim?.proof_exec, "cannot_evaluate");
  assert.equal(claim?.cause, "task-shard-absent-at-base");
  assert.ok(claim?.loadError?.includes(shard), String(claim?.loadError));
});
