import assert from "node:assert/strict";
import { test } from "node:test";

import { machineShardFilingRefusal } from "#src/lib/machine-filing.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { applyRedesignEdit, type RedesignEdit } from "#src/lib/redesign-gardener.js";
import { lintTask, taskRulingPin } from "#src/lib/task-linter.js";

// Observed 2026-12-30: 14 of the 33 pages the redesign Architect had raised named Rule 19 sizing. W1-T19918 needed files
// in a second subsystem at risk: low, and W1-T19968 also lost its scout shape because the file went after its new test.
const ID = "W1-T19968";
const REL = `plan/tasks.d/${ID}-scout-main-repair-revert-refused.yaml`;
const RUNG = "src/lib/main-health-rung.ts";
const SUITE = "test/fix-lane/scout-main-repair-revert-refused.test.ts";
const NEEDED = "src/run-task.ts";
const BLOCK = `  files:\n    - ${RUNG}\n    - ${SUITE}`;

const record = (o: { files?: string; risk?: string; head?: string[]; tail?: string } = {}): string => [
  `- id: ${ID}`, '  title: "the revert is refused"', "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto",
  ...(o.risk === "" ? [] : [o.risk ?? "  risk: low"]), ...(o.head ?? []), "  status: queued", o.files ?? BLOCK,
  "  acceptance:", '    - claim: "the revert stops being refused"', `      proof: "unit test: ${ID}: the revert lands"`, o.tail ?? "",
].join("\n");
const SCOUT = ["  author_class: machine", '  origin: "scout:main.repair.revert_refused"',
  '  design: "INVARIANT symptom-still-recorded: the row is still written when the failure occurs."'];

const edit = (...filesAdd: string[]): RedesignEdit => ({
  reason: "the cause is in the caller", filesAdd, proofs: [], amendment: "Fix the caller in src/run-task.ts.",
});

function amended(text: string, ...add: string[]): { text: string; raisedFor?: string; task: Task } {
  const out = applyRedesignEdit(text, REL, edit(...add), "f00dfeedf00dfeed", "2026-12-30");
  assert.ok("text" in out, `the edit was refused: ${"refused" in out ? out.refused : ""}`);
  return { ...out, task: parseTasksFromYaml(out.text, REL)[0]! };
}
const sizingBlocks = (task: Task) => lintTask(task).violations.filter((v) => v.check === "sizing" && v.severity === "block");

test("an added file in a second subsystem raises the record to risk high and declares the span", () => {
  assert.deepEqual(sizingBlocks(parseTasksFromYaml(record(), REL)[0]!), [], "the record is one concern before the edit");
  const out = amended(record(), NEEDED);
  assert.equal(out.task.risk, "high");
  assert.equal(out.task.band_meaning, "span");
  assert.equal(out.raisedFor, "main-health-rung, run-task");
  assert.deepEqual(sizingBlocks(out.task), []);
  assert.match(out.text, /^ {2}risk: high {2}# Rule 19 span: widened to main-health-rung, run-task by the redesign Architect$/m);
});

test("a record's own band meaning is kept when its risk is raised", () => {
  assert.equal(amended(record({ head: ["  band_meaning: blast-radius"] }), NEEDED).task.band_meaning, "blast-radius");
});

test("an edit that adds no second subsystem leaves the risk as it was", () => {
  for (const add of [[], ["test/fix-lane/main-health-rung.test.ts"]]) {
    const out = amended(record(), ...add);
    assert.equal(out.task.risk, "low", add.join());
    assert.equal(out.raisedFor, undefined);
  }
  const high = amended(record({ risk: "  risk: high # kept", head: ["  band_meaning: span"] }), NEEDED);
  assert.ok(high.text.includes("\n  risk: high # kept\n"), "a record already at high keeps its line");
  assert.equal(high.raisedFor, undefined);
});

test("a span the record already had is not the edit's to raise", () => {
  const wide = record({ files: `${BLOCK}\n    - src/lib/campaigns.ts` });
  assert.equal(sizingBlocks(parseTasksFromYaml(wide, REL)[0]!).length, 1);
  const out = amended(wide, NEEDED);
  assert.equal(out.task.risk, "low");
  assert.equal(sizingBlocks(out.task).length, 1, "the lint still refuses it");
});

test("a judged scout record goes back to its judge with its new test still last, and its landing check passes", () => {
  const exists = (path: string) => path === RUNG || path === NEEDED;
  const judged = (pin: string) => record({ head: SCOUT, tail:
    `  risk_ruling:\n    verdict: "low"\n    action: proceed\n    confidence: 0.9\n    reasons:\n      - "one file"\n    judged_at: "2026-12-29T20:00:00Z"\n    pin: "${pin}"\n` });
  const text = judged(taskRulingPin(parseTasksFromYaml(judged("0".repeat(64)), REL)[0]!));
  assert.equal(machineShardFilingRefusal(text, REL, { pathExists: exists, pathExistsAtBase: exists }), undefined, "it is admitted as judged");
  const out = amended(text, NEEDED);
  assert.deepEqual(out.task.files, [RUNG, NEEDED, SUITE]);
  assert.equal(out.task.risk, "high");
  assert.equal(out.task.verify, "human", "no ruling covers the wider record");
  assert.equal(out.task.risk_ruling, undefined);
  assert.equal(machineShardFilingRefusal(out.text, REL, { pathExists: exists, pathExistsAtBase: exists }), undefined);
});

test("a one-line scout list also keeps its new test last, quoted or not", () => {
  for (const [files, want] of [
    [`  files: [${RUNG}, ${SUITE}]`, `  files: [${RUNG}, ${NEEDED}, ${SUITE}]`],
    [`  files: ["${RUNG}", "${SUITE}"]  # two`, `  files: ["${RUNG}", ${NEEDED}, "${SUITE}"]  # two`],
    [`  files: [${SUITE}]`, `  files: [${NEEDED}, ${SUITE}]`],
  ] as const) {
    const out = amended(record({ files, head: SCOUT }), NEEDED);
    assert.ok(out.text.includes(`\n${want}\n`), out.text);
  }
});
