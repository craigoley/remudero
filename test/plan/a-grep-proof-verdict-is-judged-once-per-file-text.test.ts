import assert from "node:assert/strict";
import { test } from "node:test";

import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { grepVerdictsJudged, lintTask } from "#src/lib/task-linter.js";

const TARGET = "src/lib/plan.ts";
const RECORD = "plan/tasks.d/W1-T90001-fixture.yaml";

function task(id: string, proofs: string[]): Task {
  const acceptance = proofs.map((proof, i) => ({ claim: `c${i + 1}`, proof }) as AcceptanceCriterion);
  return { id, title: "fixture", repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "medium",
    status: "queued", attempts: 0, origin: "architect", files: [TARGET], acceptance };
}

const grepChecks = new Set(["proof-grep-comment-only", "proof-grep-already-true", "proof-grep-unmatchable", "proof-grep-self-certifying"]);
const lintWith = (t: Task, files: Record<string, string>) => {
  const before = grepVerdictsJudged();
  const violations = lintTask(t, { readGrepProofFile: (rel) => files[rel], baseAcceptance: [] }).violations
    .filter((v) => grepChecks.has(v.check)).map((v) => v.check).sort();
  return { violations, judged: grepVerdictsJudged() - before };
};

test("W1-T17645 criterion 1: the same proofs over unchanged file text are judged once, then read back", () => {
  const files = { [TARGET]: "// marker phrase in a comment\nconst marker = 1;\nconst Seam\n  phrase = 2;\n" };
  const t = task("W1-T90002", ["grep: marker phrase in src/lib/plan.ts", "grep: const marker in src/lib/plan.ts", "grep: Seam phrase in src/lib/plan.ts"]);
  const first = lintWith(t, files);
  assert.ok(first.judged > 0, "the first lint judges its grep proofs");
  const again = lintWith(t, { [TARGET]: `${files[TARGET]}` });
  assert.equal(again.judged, 0, "an equal text read afresh is not judged again");
  assert.deepEqual(again.violations, first.violations, "and the verdicts are the same");
});

test("W1-T17645 criterion 2: a changed file text is judged afresh and its verdict follows the new text", () => {
  const t = task("W1-T90003", ["grep: needle phrase in src/lib/plan.ts"]);
  const asComment = lintWith(t, { [TARGET]: "// needle phrase\n" });
  assert.deepEqual(asComment.violations, ["proof-grep-already-true", "proof-grep-comment-only"]);
  const asCode = lintWith(t, { [TARGET]: "const x = 'needle phrase';\n" });
  assert.ok(asCode.judged > 0, "the changed text is judged");
  assert.deepEqual(asCode.violations, ["proof-grep-already-true"], "no longer comment-only once the match is code");
  const gone = lintWith(t, { [TARGET]: "const y = 2;\n" });
  assert.deepEqual(gone.violations, [], "absent: nothing to refuse");
  const back = lintWith(t, { [TARGET]: "// needle phrase\n" });
  assert.deepEqual(back.violations, asComment.violations, "the first text's verdicts return with it");
});

test("W1-T17645 criterion 1: a task's own plan record is judged as that task reads it, not as another task's", () => {
  const record = (id: string) => `- id: ${id}\n  title: own words here\n  acceptance:\n    - claim: c1\n      proof: "grep: own words here in ${RECORD}"\n`;
  const text = `${record("W1-T90001")}${record("W1-T90004")}`;
  const own = lintWith(task("W1-T90001", [`grep: own words here in ${RECORD}`]), { [RECORD]: text });
  lintWith(task("W1-T90005", [`grep: own words here in ${RECORD}`]), { [RECORD]: text });
  const ownAgain = lintWith(task("W1-T90001", [`grep: own words here in ${RECORD}`]), { [RECORD]: text });
  assert.deepEqual(ownAgain.violations, own.violations, "each task keeps its own reading of the same record");
  assert.equal(ownAgain.judged, 0);
});
