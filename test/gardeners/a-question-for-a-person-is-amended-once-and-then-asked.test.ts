import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { insertRefusalAmendment, liveRefusals, refusalAmendmentComment, refusalHoldRecordChanged, refusalsByHold, type WorkerRefusal } from "#src/lib/refusal-amendment.js";
import { buildRedesignSources, redesignInventory, REDESIGN_JUDGED_STEP } from "#src/lib/redesign-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// A task whose design waits for a person's ruling was amended twice with ledger steps, and built three times to the same
// refusal. Another had its proofs rewritten to look for placeholder text.

const NOW = Date.parse("2027-01-02T08:00:00.000Z");
const ID = "W1-T14244";
const REL = `plan/tasks.d/${ID}-example.yaml`;
const ASKED_AGAIN = "OPERATOR INPUT STILL MISSING";

const RECORD = [
  `- id: ${ID}`, "  title: example", "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
  "  priority: 1", "  status: queued", "  attempts: 0", "  files:", "    - src/lib/example.ts", "  acceptance:",
  "    - claim: the criterion is unmet", '      proof: "unit test: the criterion is unmet"',
  "    - claim: the head is read again", '      proof: "unit test: the head is read again"', "",
].join("\n");

type Refused = Array<[criterion: number, refusalClass: WorkerRefusal["refusalClass"]]>;

/** The pointer production writes when a build refuses these criteria. */
function refused(text: string, criteria: Refused, build: number): string {
  const pointed = insertRefusalAmendment(text, ID, refusalAmendmentComment(ID, `${ID}-${build}`,
    criteria.map(([criterion, refusalClass]) => ({ criterion, refusalClass, detail: "the ruling needs the operator's release" })), `2027-01-02T0${build}:00:00.000Z`));
  assert.ok(pointed);
  return pointed;
}

/** `before` was refused and amended by a redesign; the next build then refused `after`. */
const refusedTwice = (before: Refused, after: Refused): string =>
  refused(refusalHoldRecordChanged(refused(RECORD, before, 4), "427f5935d30dec56", "2027-01-02"), after, 5);

const LEDGER = { ledger_evidence: { steps: ["review.posted"], window_days: 7 } };
const UNIT = { proofs: [{ criterion: 1, proof: "unit test: the criterion is unmet when nothing ran" }] };
const GREP = { proofs: [{ criterion: 1, proof: "grep: criterion placeholder in src/lib/example.ts" }] };
const FILE = { files_add: ["test/example.test.ts"] };

async function redesign(t: TestContext, shard: string, edit: object) {
  const root = ownedFixtureDir(t, "redesign-asks-once").dir;
  for (const dir of ["plan/tasks.d", "src/lib", "state", "test"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "src/lib/example.ts"), "export {};\n");
  writeFileSync(join(root, REL), shard);
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const asked: Escalation[] = [];
  const clock = fixedClock(NOW);
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock, seed: 1,
    log: (step, extra = {}) => { rows.push({ ...extra, step, ts: clock.iso() }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => "https://example.test/pull/1", dispose: () => {} }),
    escalate: (question: Escalation) => { asked.push(question); return "https://example.test/issues/1"; },
  };
  const inventory = await redesignInventory(buildRedesignSources(deps, {
    clock, settled: () => new Set(), ledgerSteps: async () => new Set(["review.posted"]),
    plan: () => {
      const tasks = parseTasksFromYaml(readFileSync(join(root, REL), "utf8"), REL);
      return { open: tasks, all: tasks, shards: new Map([[ID, REL]]) };
    },
    ledger: (steps) => rows.filter((row) => steps.includes(String(row.step))),
    pathKind: (rel) => rel === "src/lib/example.ts" ? "file" : "none",
    judgeText: async (prompt) => {
      prompts.push(prompt);
      return `REDESIGN: ${JSON.stringify({ verdict: "amend", reason: "The record lacks the decision", files_add: [], proofs: [], amendment: "Use the staged decision.", ...edit })}`;
    },
  }), deps);
  return { actions: inventory.actions.map((action) => action.class), prompt: prompts[0]!, asked,
    judged: rows.filter((row) => row.step === REDESIGN_JUDGED_STEP).map((row) => row.outcome) };
}

test("a criterion refused again for a person's input, after an amendment answered it, goes to the person", async (t) => {
  const shard = refusedTwice([[1, "needs-operator-input"], [2, "needs-operator-input"]], [[1, "needs-operator-input"], [2, "needs-operator-input"]]);
  for (const [name, edit] of Object.entries({ LEDGER, UNIT, GREP, FILE })) {
    const { actions, asked, judged, prompt } = await redesign(t, shard, edit);
    assert.deepEqual([actions, judged], [[], ["refused"]], `${name}: the record stays held`);
    assert.equal(asked.length, 1, `${name}: one question`);
    assert.match(asked[0]!.detail, /refused criterion 1, 2 as needs-operator-input again/);
    assert.match(asked[0]!.detail, /the ruling needs the operator's release/, "the person reads what the worker lacked");
    assert.ok(prompt.includes(ASKED_AGAIN) && !prompt.includes("OPERATOR INPUT MISSING"), "the Architect is told not to amend again");
  }
});

test("a proof that only looks for a text does not answer a refusal for a person's input", async (t) => {
  const shard = refused(RECORD, [[1, "needs-operator-input"]], 4);
  const text = await redesign(t, shard, GREP);
  assert.deepEqual([text.actions, text.judged, text.asked.length], [[], ["refused"], 1]);
  assert.match(text.prompt, /Only a `unit test:` proof counts as a changed proof here/);
  for (const [name, edit] of Object.entries({ LEDGER, UNIT, FILE, both: { ...GREP, ...LEDGER } })) {
    const { actions, asked } = await redesign(t, shard, edit);
    assert.deepEqual([actions, asked.length], [["amend"], 0], `${name}: a first answer still lands`);
  }
});

test("another criterion, another reason or a released refusal is not the same question", async (t) => {
  const cases: Array<[string, string]> = [
    ["another criterion", refusedTwice([[1, "needs-operator-input"]], [[2, "needs-operator-input"]])],
    ["refused before for another reason", refusedTwice([[1, "outside-declared-files"]], [[1, "needs-operator-input"]])],
    ["refused now for another reason", refusedTwice([[1, "needs-operator-input"]], [[1, "outside-declared-files"]])],
  ];
  for (const [name, shard] of cases) {
    const { actions, asked, prompt } = await redesign(t, shard, LEDGER);
    assert.deepEqual([actions, asked.length, prompt.includes(ASKED_AGAIN)], [["amend"], 0, false], name);
  }
});

test("a shard's refusals are split by whether their hold still stands", () => {
  const { live, amended } = refusalsByHold(refusedTwice([[1, "needs-operator-input"]], [[2, "premise-rotted"]]));
  assert.deepEqual(amended.map((one) => [one.criterion, one.class]), [[1, "needs-operator-input"]]);
  assert.deepEqual(live.map((one) => [one.criterion, one.class]), [[2, "premise-rotted"]]);
  assert.deepEqual(live, liveRefusals(refusedTwice([[1, "needs-operator-input"]], [[2, "premise-rotted"]])));
});
