import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { outputContractLines, renderAnchorBlock } from "#src/lib/compaction.js";
import { renderImplementPrompt } from "#src/lib/prompt-render.js";
import type { Task } from "#src/lib/plan.js";

const task = {
  id: "W1-T9", title: "fixture", repo: "remudero", depends_on: [], type: "implement", risk: "low", verify: "auto",
  status: "queued", attempts: 0, prompt: "do the thing", acceptance: [{ claim: "c", proof: "unit test: x" }],
} as Task;

/** Instructions only a worker with git, gh and a shell can follow. */
const PUBLISHING = [
  /CHECKPOINT AS YOU GO/, /git push/, /gh pr (?:create|edit)/, /gh api/, /COMMIT MESSAGE — HOSTED/, /npm run --silent (?:comment-load-signal|source-size-ratchet|rule15-precheck)/, /rmd census-membership/,
  /You may create or update the PR/, /LAST line of the PR body/, /YOUR PR BODY IS CHECKED/, /Your PR body MUST/,
];

test("a build worker the harness commits for is not told to commit, push or open a pull request", () => {
  const surfaces = {
    contract: outputContractLines(task.id, true).join("\n"),
    anchor: renderAnchorBlock(task, "run-1", "", true),
    prompt: renderImplementPrompt(task, "", "run-1", "", "", "", "", true),
  };
  for (const [name, text] of Object.entries(surfaces)) {
    for (const instruction of PUBLISHING) assert.doesNotMatch(text, instruction, `${name}: ${instruction}`);
    assert.match(text, /The harness commits your edits, pushes the branch and/, name);
  }
});

test("a build worker the harness commits for keeps the report lines and check rules it can act on", () => {
  const contract = outputContractLines(task.id, true).join("\n");
  for (const kept of [
    /COMMIT_MESSAGE: <type>/, /LEARNINGS_USED:/, /SKILLS_USED:/, /ALREADY_SATISFIED:/, /DECISION_REQUEST/, /## Follow-ups/,
    /NEVER background a long job/, /do NOT record a number/, /it hands that step back to you once to fix/,
    /for EVERY task acceptance\s+criterion, say how your edits satisfy it/,
  ]) assert.match(contract, kept);
});

test("a build worker with a shell keeps the exact contract it had", () => {
  // Re-taken for W1-T19954: the contract now says what to do when another task already did the work
  // (test/ledger/a-builder-says-when-another-task-already-did-the-work.test.ts pins the new words).
  const digest = createHash("sha256").update(outputContractLines("T").join("\n")).digest("hex");
  assert.equal(digest, "b9dd009c8f2744f41fd4bcad4c75ecdcae5c75a8e5e9f2c000121f9640816152");
});
