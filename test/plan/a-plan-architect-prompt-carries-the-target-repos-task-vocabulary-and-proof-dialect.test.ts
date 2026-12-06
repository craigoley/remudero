import assert from "node:assert/strict";
import { test } from "node:test";
import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import { TASK_TYPES } from "#src/lib/plan.js";
import { runRelintLoop, type RelintViolation } from "#src/lib/relint.js";
import { parseWhitelistedProof } from "#src/lib/review.js";

// W1-T15902: four 12-03 expand runs on product repos refused after three attempts, each repeating one lint finding the
// prompt never stated. These tests hold the rules in the prompt and check its proof-dialect advice against the parser.
const prompt = planArchitectPrompt("expand", "add the next pages", "PLAN-expand-1", ["SITE-T1"]);

test("a plan architect prompt carries the target repo's task types and proof dialect", () => {
  assert.match(prompt, new RegExp(`\`type:\` is a closed set: ${TASK_TYPES.join(" \\| ")}\\.`));
  assert.match(prompt, /suite root is `test\/` \(node\)/);
  assert.match(prompt, /suites live under\s+`tests\/` and run on Vitest\) a `unit test:` proof is a test TITLE, never a file path/);
  // The advice matches the parser the plan lane lints with (no target owner): a product `tests/` path is refused, a title
  // and a core `test/` path both parse.
  assert.equal(parseWhitelistedProof("unit test: tests/unit/why-remudero-page.test.tsx"), null);
  assert.notEqual(parseWhitelistedProof("unit test: the why page names the three proofs"), null);
  assert.notEqual(parseWhitelistedProof("unit test: test/plan/x.test.ts"), null);
});

test("the plan architect prompt carries the task record schema", () => {
  assert.match(prompt, /every new task carries id, title, repo, type, verify, files and acceptance/);
  assert.match(prompt, /each item is \{claim: "<non-empty string>", proof: "<dialect>: \.\.\."\}\s+with an optional `kind: guard`/);
});

test("the plan architect prompt carries rule 19 sizing and the invariant declaration rule", () => {
  assert.match(prompt, /RULE 19 SIZING: one concern per task/);
  assert.match(prompt, /carry `risk: high` with `band_meaning: span`/);
  assert.match(prompt, /one line `INVARIANT <slug>: <statement>`/);
  assert.match(prompt, /the single line `NO-INVARIANTS: <reason>`/);
  assert.match(prompt, /Each invariant claim needs its own distinct\s+executable proof/);
});

test("a plan lint finding returns verbatim to the next plan attempt", async () => {
  const finding: RelintViolation = { check: "proof-dialect", severity: "block", message: "task SITE-T1: criterion 1 proof cannot execute" };
  const prompts: string[] = [];
  let lints = 0;
  const loop = await runRelintLoop<string>({
    lane: "plan",
    filedIds: ["SITE-T1"],
    initialPrompt: prompt,
    run: async (p) => { prompts.push(p); return "propose"; },
    filed: () => true,
    lint: () => (lints++ === 0 ? [finding] : []),
    log: () => {},
  });
  assert.equal(loop.stop, "clean");
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.startsWith(prompt));
  assert.ok(prompts[1]!.includes(finding.message));
});
