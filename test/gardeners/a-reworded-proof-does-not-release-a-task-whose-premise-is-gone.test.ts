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

// A task refused because its premise is gone was amended with a reworded proof. The changed record released the hold, and
// the fleet queued the same dead task again: six records were amended that way by 2026-12-26, and none merged.

const NOW = Date.parse("2026-12-15T12:43:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ID = "W1-T100";
const REL = `plan/tasks.d/${ID}-example.yaml`;
const PROOF = "unit test: the record states the measured result";
const REFUSED_AT = "2026-12-15T08:12:29.190Z";
const HOLD = "this task is held from dispatch until its record changes";
const REASON = "Restate the proof to run the updated test file";
const ASK = "PREMISE GONE";

const BARE = [
  `- id: ${ID}`, "  title: example", "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: human", "  risk: low",
  "  priority: 1", "  status: queued", "  attempts: 0", "  files:", "    - src/lib/example.ts", "  acceptance:",
  "    - claim: the record states the measured result", `      proof: ${JSON.stringify(PROOF)}`,
  "    - claim: the record names the host", '      proof: "unit test: the record names the host"', "",
].join("\n");

/** The pointer production writes: every refusal of one run above the single hold line that closes the run. */
function refused(text: string, classes: Array<WorkerRefusal["refusalClass"]>, at = REFUSED_AT): string {
  const refusals = classes.map((refusalClass, i) => ({ criterion: i + 1, refusalClass, detail: `main already does what claim ${i + 1} asks for` }));
  const pointed = insertRefusalAmendment(text, ID, refusalAmendmentComment(ID, "DAEMON-1@f4a25ce", refusals, at));
  assert.ok(pointed);
  return pointed;
}

const amend = (edit: { files_add?: string[]; proofs?: Array<{ criterion: number; proof: string }> } = {}) =>
  `REDESIGN: ${JSON.stringify({ verdict: "amend", reason: REASON, files_add: [], proofs: [], amendment: "Run the existing test file; nothing else changes.", ...edit })}`;

function world(t: { after: (fn: () => void) => void }, shard: string, answer: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-redesign-premise-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["plan/tasks.d", "src/lib", "state", "test"]) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ["example", "elsewhere"]) writeFileSync(join(root, `src/lib/${name}.ts`), "export {};\n");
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

/** A second source file needs a record sized for more than one concern. */
const WIDE = BARE.replace("  risk: low", "  risk: high\n  band_meaning: span");
const NEW_PROOF = { criterion: 1, proof: "unit test: the record states the restated result" };

test("a reworded proof or a new test does not release a hold for a gone premise, and a person is asked once", async (t) => {
  const held = refused(BARE, ["premise-rotted", "premise-rotted"]);
  const edits = [{}, { proofs: [NEW_PROOF] }, { files_add: ["test/example.test.ts"], proofs: [NEW_PROOF] }, { files_add: ["src/lib/example.ts"] }];
  for (const edit of edits) {
    const w = world(t, held, amend(edit));
    const inventory = await w.pass();
    assert.deepEqual(inventory.actions, [], `no edit is left to land for ${JSON.stringify(edit)}`);
    assert.equal(w.read(), held, "the record and its hold line are as they were");
    assert.equal(w.judged()[0]?.outcome, "refused");
    assert.equal(w.asked.length, 1);
    assert.match(w.asked[0]!.detail, /does not bring the premise back/);
    assert.ok(w.asked[0]!.detail.includes(REASON), "the person sees what the Architect proposed");
    await w.pass();
    assert.equal(w.asked.length, 1, "the same evidence asks no second question");
  }
});

test("the question about a gone premise recommends retiring the record, and any other question still recommends amending it", async (t) => {
  const grill = `REDESIGN: ${JSON.stringify({ verdict: "grill", reason: "the claims cannot be preserved" })}`;
  const recommended = async (shard: string) => { const w = world(t, shard, grill); await w.pass(); return w.asked[0]!.recommendation; };
  assert.equal(await recommended(refused(BARE, ["premise-rotted", "outside-declared-files"])), "retire-record");
  assert.equal(await recommended(refused(BARE, ["outside-declared-files"])), "amend-record");
});

test("only a task whose premise is gone gets the premise instruction", async (t) => {
  const prompt = async (shard: string) => { const w = world(t, shard, amend()); await w.pass(); return w.prompts[0]!; };
  const gone = await prompt(refused(BARE, ["premise-rotted"]));
  assert.match(gone.slice(gone.indexOf(ASK)), /^PREMISE GONE[\s\S]*Answer RETIRE[\s\S]*add the source file[\s\S]*answer GRILL/);
  assert.equal((await prompt(refused(BARE, ["outside-declared-files"]))).includes(ASK), false);
  const released = refusalHoldRecordChanged(refused(BARE, ["premise-rotted"]), "0123456789abcdef", "2026-12-14");
  assert.equal((await prompt(refused(released, ["outside-declared-files"], "2026-12-15T09:00:00.000Z"))).includes(ASK), false);
});

test("an amendment that gives the next build somewhere to work still lands", async (t) => {
  const released = refusalHoldRecordChanged(refused(BARE, ["premise-rotted"]), "0123456789abcdef", "2026-12-14");
  const cases: Array<[string, string, string]> = [
    ["another source file, for a gone premise", refused(WIDE, ["premise-rotted"]), amend({ files_add: ["src/lib/elsewhere.ts"] })],
    ["a changed proof, for another refusal class", refused(BARE, ["proof-unexecutable-at-head"]), amend({ proofs: [NEW_PROOF] })],
    ["a changed proof, after the premise hold was released", refused(released, ["proof-unexecutable-at-head"], "2026-12-15T09:00:00.000Z"), amend({ proofs: [NEW_PROOF] })],
  ];
  for (const [label, shard, answer] of cases) {
    const w = world(t, shard, answer);
    const inventory = await w.pass();
    assert.deepEqual(inventory.actions.map((a) => a.class), ["amend"], `${label}: ${JSON.stringify(w.judged())}`);
    assert.equal(w.prompts.length, 1, `${label} needs no repair`);
    assert.equal(w.asked.length, 0, label);
  }
});
