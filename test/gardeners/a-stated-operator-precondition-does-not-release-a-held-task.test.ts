import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Clock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { insertRefusalAmendment, refusalAmendmentComment, refusalHoldRecordChanged, type WorkerRefusal } from "#src/lib/refusal-amendment.js";
import { buildRedesignSources, redesignInventory, REDESIGN_JUDGED_STEP, type RedesignSources } from "#src/lib/redesign-gardener.js";

// W1-T16983: a task refused for operator input was amended with words that only named the missing decision. The changed
// record released the hold, and the fleet built the same unbuildable task again.

const NOW = Date.parse("2026-12-15T12:43:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ID = "W1-T16983";
const REL = `plan/tasks.d/${ID}-example.yaml`;
const PROOF = "unit test: the record states the measured result";
const REFUSED_AT = "2026-12-15T08:12:29.190Z";
const HOLD = "this task is held from dispatch until its record changes";
const REASON = "Add a precondition that the operator decides before the measurement";
const ASK = "OPERATOR INPUT MISSING";

const BARE = [
  `- id: ${ID}`, "  title: example", "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: human", "  risk: low",
  "  priority: 1", "  status: queued", "  attempts: 0", "  files:", "    - src/lib/example.ts", "  acceptance:",
  "    - claim: the record states the measured result", `      proof: ${JSON.stringify(PROOF)}`,
  "    - claim: the record names the host", '      proof: "unit test: the record names the host"', "",
].join("\n");

/** The pointer production writes: every refusal of one run above the single hold line that closes the run. */
function refused(text: string, classes: Array<WorkerRefusal["refusalClass"]>, at = REFUSED_AT): string {
  const refusals = classes.map((refusalClass, i) => ({ criterion: i + 1, refusalClass, detail: `the worker cannot reach input ${i + 1}` }));
  const pointed = insertRefusalAmendment(text, ID, refusalAmendmentComment(ID, "DAEMON-1@f4a25ce", refusals, at));
  assert.ok(pointed);
  return pointed;
}

const amend = (edit: { files_add?: string[]; proofs?: Array<{ criterion: number; proof: string }> } = {}) =>
  `REDESIGN: ${JSON.stringify({ verdict: "amend", reason: REASON, files_add: [], proofs: [], amendment: "The operator must record the decision first.", ...edit })}`;

function world(t: { after: (fn: () => void) => void }, shard: string, answer: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-redesign-precondition-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["plan/tasks.d", "src/lib", "state", "test"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "src/lib/example.ts"), "export {};\n");
  writeFileSync(join(root, REL), shard);
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const asked: Escalation[] = [];
  const clock: Clock = { now: () => NOW, date: () => new Date(NOW), iso: () => iso(NOW) };
  const sources: Partial<RedesignSources> = {
    clock,
    plan: () => {
      const tasks = parseTasksFromYaml(readFileSync(join(root, REL), "utf8"), REL);
      return { open: tasks, all: tasks, shards: new Map([[ID, REL]]) };
    },
    readShard: (rel) => readFileSync(join(root, rel), "utf8"),
    ledger: (steps, since) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
    pathKind: (rel) => { const st = statSync(join(root, rel), { throwIfNoEntry: false }); return st === undefined ? "none" : st.isFile() ? "file" : "dir"; },
    judgeText: async (prompt) => { prompts.push(prompt); return answer; },
    settled: () => new Set(),
  };
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock, seed: 1,
    log: (step, extra = {}) => { rows.push({ task_id: "DAEMON", ...extra, step, ts: iso(NOW) }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => "https://example.test/pull/1", dispose: () => {} }),
    escalate: (e: Escalation) => { asked.push(e); return `https://example.test/issues/${asked.length}`; },
  };
  return {
    prompts, asked, read: () => readFileSync(join(root, REL), "utf8"),
    judged: () => rows.filter((r) => r.step === REDESIGN_JUDGED_STEP),
    pass: () => redesignInventory(buildRedesignSources(deps, sources), deps),
  };
}

test("W1-T16983 criterion 1: a stated operator precondition is refused and the operator is asked once", async (t) => {
  const held = refused(BARE, ["needs-operator-input", "needs-operator-input"]);
  assert.equal(held.split(HOLD).length, 2, "one hold line closes the run of two pointers");
  // Restating a proof as it stands, or declaring a file the task already has, changes nothing either.
  for (const answer of [amend(), amend({ files_add: ["src/lib/example.ts"], proofs: [{ criterion: 1, proof: PROOF }] })]) {
    const w = world(t, held, answer);
    const inventory = await w.pass();
    assert.deepEqual(inventory.actions, [], "no edit is left to land");
    assert.equal(w.read(), held, "the record and its hold line are as they were");
    assert.equal(w.judged()[0]?.outcome, "refused");
    assert.equal(w.asked.length, 1);
    assert.match(w.asked[0]!.detail, /stating the missing input does not supply it/);
    assert.ok(w.asked[0]!.detail.includes(REASON), "the operator sees what the Architect proposed");
    await w.pass();
    assert.equal(w.asked.length, 1, "the same evidence asks no second question");
  }
});

test("W1-T16983 criterion 2: only a task waiting on operator input gets the operator-input instruction", async (t) => {
  const prompt = async (shard: string) => { const w = world(t, shard, amend()); await w.pass(); return w.prompts[0]!; };
  const waiting = await prompt(refused(BARE, ["needs-operator-input"]));
  assert.ok(waiting.includes(ASK));
  assert.match(waiting.slice(waiting.indexOf(ASK)), /precondition does not supply it[\s\S]*Change a proof or add a file[\s\S]*answer GRILL/);
  const other = await prompt(refused(BARE, ["outside-declared-files"]));
  assert.equal(other.includes(ASK), false);
  // A needs-operator-input hold an earlier redesign released is history, whatever refused the task since.
  const released = refusalHoldRecordChanged(refused(BARE, ["needs-operator-input"]), "0123456789abcdef", "2026-12-14");
  const since = await prompt(refused(released, ["outside-declared-files"], "2026-12-15T09:00:00.000Z"));
  assert.ok(since.includes("[needs-operator-input]"), "the released pointer is still in the record the Architect reads");
  assert.equal(since.includes(ASK), false);
});

test("W1-T16983 criterion 3: other amendments still land", async (t) => {
  const operator = refused(BARE, ["needs-operator-input"]);
  const released = refusalHoldRecordChanged(operator, "0123456789abcdef", "2026-12-14");
  const cases: Array<[string, string, string]> = [
    ["words alone, for another refusal class", refused(BARE, ["outside-declared-files"]), amend()],
    ["words alone, after the operator-input hold was released", refused(released, ["proof-unexecutable-at-head"], "2026-12-15T09:00:00.000Z"), amend()],
    ["a changed proof, for operator input", operator, amend({ proofs: [{ criterion: 1, proof: "unit test: the record states the simulated result" }] })],
    ["an added file, for operator input", operator, amend({ files_add: ["test/example.test.ts"] })],
  ];
  for (const [label, shard, answer] of cases) {
    const w = world(t, shard, answer);
    const inventory = await w.pass();
    assert.deepEqual(inventory.actions.map((a) => a.class), ["amend"], `${label}: ${JSON.stringify(w.judged())}`);
    assert.equal(w.prompts.length, 1, `${label} needs no repair`);
    assert.equal(w.asked.length, 0, label);
  }
});
