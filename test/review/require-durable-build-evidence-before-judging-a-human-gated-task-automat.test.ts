import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVerifyHumanJudgePrompt, type ShardUnderJudgement } from "#src/lib/verify-human-judge.js";

const shard: ShardUnderJudgement = {
  id: "T-HUMAN-GATED",
  title: "Verify a build fix",
  rationale: "The fix was awaiting operator verification.",
  acceptance: ["The fix is verified"],
  ageDays: 10,
  depsAllMerged: true,
  citedInSrc: false,
};

test("the prompt separates no_pr reporting from landed build evidence", () => {
  const prompt = buildVerifyHumanJudgePrompt(shard);
  assert.match(prompt, /A worker completion report ending in `no_pr` records only a run outcome\./);
  assert.match(prompt, /To establish that a fix landed, require durable evidence/);
});

test("the prompt treats a no_pr-only completion report as insufficient for automate", () => {
  const prompt = buildVerifyHumanJudgePrompt(shard);
  assert.match(prompt, /A `no_pr` report alone is insufficient to choose automate or conclude\s+that the build can proceed without operator input\./);
});
