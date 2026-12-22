// W1-T17792. On 2026-12-22 the machine-filing admission refused 3 of the 41 queued machine records in the ops catalog.
// Each waited for a ruling at verify: human, and each had gained a dependency in a later edit. A waiting record cannot
// dispatch, so its dependency holds nothing back yet; once released it must still wait for that dependency.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runnableCandidates } from "#src/lib/drain.js";
import { loadPlanFromYaml, machineFilingAdmissionViolations, newTestPath, type Task } from "#src/lib/plan.js";

const DEP = "W1-T9801";
const OWNER = "src/lib/sweep.ts";
const NEW_TEST = "test/sweep/flow-review-failed.test.ts";
const FINGERPRINT = "ab".repeat(32);

const YAML = `- id: ${DEP}
  title: "the task it waits for"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  status: queued
  files: [${OWNER}]
- id: W1-T9802
  title: "a waiting gardener record"
  repo: remudero
  depends_on: [${DEP}]
  type: implement
  verify: human
  risk: low
  status: queued
  attempts: 0
  author_class: machine
  origin: "flow-blocker:review-failed"
  files:
    - ${OWNER}
    - ${NEW_TEST}
`;

function filed(over: Partial<Task> = {}, context: { merged?: boolean; released?: boolean } = {}) {
  const plan = loadPlanFromYaml(YAML, "waiting-gardener-record");
  const task = Object.assign(plan.tasks[1]!, over);
  const isMerged = (t: Task) => t.id === DEP && context.merged === true;
  const reasons = machineFilingAdmissionViolations(task, {
    plan, isMerged, releasedIds: new Set(context.released ? [task.id] : []), pathExists: (path) => path === OWNER, pathExistsAtBase: () => false,
  }).join("; ");
  return { reasons, startable: runnableCandidates(plan, (id) => id === DEP && context.merged === true, 10).map((t) => t.id) };
}

const PROCEED: Task["risk_ruling"] = {
  verdict: "low", action: "proceed", confidence: 0.95, reasons: ["fixture ruling"], judged_at: "2026-12-22T00:00:00.000Z", pin: "0".repeat(64),
};

test("W1-T17792 a waiting gardener record that depends on an unmerged task is admitted", () => {
  const flow = filed();
  assert.equal(flow.reasons, "");
  assert.deepEqual(flow.startable, [DEP], "being admitted does not let the waiting record start");
  for (const [family, over] of Object.entries<Partial<Task>>({
    papercut: { origin: `papercut:${FINGERPRINT}`, files: [OWNER, newTestPath(`papercut-${FINGERPRINT.slice(0, 16)}`, [OWNER], "papercuts")] },
    "ci-friction": { origin: "ci-friction:check:rule-checks" },
    "comment-compression": { origin: `comment-compression:${OWNER}` },
  })) assert.equal(filed(over).reasons, "", family);
});

test("W1-T17792 a released flow remedy with a merged dependency keeps its new test file", () => {
  assert.equal(filed({ verify: "auto", risk_ruling: PROCEED }, { merged: true }).reasons, "");
});

test("W1-T17792 a released record with an unmerged dependency is still refused", () => {
  assert.match(filed({ verify: "auto", risk_ruling: PROCEED }).reasons, new RegExp(`has unmerged dependencies: ${DEP}`));
  assert.match(filed({}, { released: true }).reasons, new RegExp(`has unmerged dependencies: ${DEP}`), "a ledger release counts as released");
});

test("W1-T17792 a waiting record of no admitted shape is still refused", () => {
  for (const depends_on of [[], [DEP]]) {
    const { reasons } = filed({ depends_on, origin: "unknown:filer" });
    assert.match(reasons, /is verify:human — not auto-runnable/);
    assert.match(reasons, new RegExp(`exist in neither the checkout nor the base tree: ${NEW_TEST}`));
  }
});

test("W1-T17792 a waiting record that depends on a task missing from the plan is refused", () => {
  assert.match(filed({ depends_on: ["W1-T9899"] }).reasons, /depends on task\(s\) missing from the plan: W1-T9899/);
});
