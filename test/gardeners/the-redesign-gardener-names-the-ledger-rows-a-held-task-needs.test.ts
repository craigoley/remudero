import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import type { Clock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml, type LedgerEvidenceSpec } from "#src/lib/plan.js";
import { insertRefusalAmendment, refusalAmendmentComment } from "#src/lib/refusal-amendment.js";
import { applyRedesignEdit, buildRedesignSources, redesignInventory, REDESIGN_JUDGED_STEP, type RedesignAction, type RedesignSources } from "#src/lib/redesign-gardener.js";

// W1-T17184: a worker cannot read the ledger, so a report task that names no rows, or too few, is refused as
// needs-operator-input. Only a person could add the names, because the Architect's edit had no field for them.

const NOW = Date.parse("2026-12-17T02:43:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ID = "W1-T17184";
const REL = `plan/tasks.d/${ID}-example.yaml`;
const NAMED = "  ledger_evidence: {steps: [mount.exploration], window_days: 60}\n";

const record = (evidence = "") => [
  `- id: ${ID}`, "  title: example", "  repo: remudero", "  depends_on: []", "  type: recon\n" + evidence + "  verify: human", "  risk: low",
  "  priority: 1", "  status: queued", "  attempts: 0", "  files:", "    - docs/forensics/example.md", "  acceptance:",
  "    - claim: the record states the failed share of the calls", '      proof: "grep: failed share in docs/forensics/example.md"', "",
].join("\n");

/** The pointer production writes when a fix worker refuses a criterion because it cannot read the rows it counts. */
function held(text: string): string {
  const pointed = insertRefusalAmendment(text, ID, refusalAmendmentComment(ID, "work-fix-dispatch-1@982055b",
    [{ criterion: 1, refusalClass: "needs-operator-input", detail: "an extract of the assignment and terminal rows is required" }], "2026-12-17T01:30:00.000Z"));
  assert.ok(pointed);
  return pointed;
}

const answer = (evidence?: unknown, files: string[] = []) => `REDESIGN: ${JSON.stringify({ verdict: "amend",
  reason: "The criterion counts rows the worker cannot read", files_add: files, proofs: [], amendment: "Measure from the staged rows.",
  ...(evidence === undefined ? {} : { ledger_evidence: evidence }) })}`;

function world(t: { after: (fn: () => void) => void }, shard: string, reply: string | string[], archives: Record<string, Buffer> = ARCHIVES) {
  const root = mkdtempSync(join(tmpdir(), "rmd-redesign-ledger-rows-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["state", "docs/forensics", "plan/tasks.d"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "docs/forensics/example.md"), "# example\n");
  writeFileSync(join(root, REL), shard);
  for (const [stamp, body] of Object.entries(archives)) writeFileSync(join(root, "state", `ledger.${stamp}.ndjson.gz`), body);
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
    ledger: (steps, since) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
    pathKind: (rel) => { const st = statSync(join(root, rel), { throwIfNoEntry: false }); return st === undefined ? "none" : st.isFile() ? "file" : "dir"; },
    judgeText: async (prompt) => { prompts.push(prompt); return typeof reply === "string" ? reply : reply[prompts.length - 1]!; },
    settled: () => new Set(),
  };
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock, seed: 1,
    log: (step, extra = {}) => { rows.push({ task_id: "DAEMON", ...extra, step, ts: iso(NOW) }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => "https://example.test/pull/1", dispose: () => {} }),
    escalate: (e: Escalation) => { asked.push(e); return `https://example.test/issues/${asked.length}`; },
  };
  return { prompts, asked, judged: () => rows.filter((r) => r.step === REDESIGN_JUDGED_STEP),
    pass: () => redesignInventory(buildRedesignSources(deps, sources), deps) };
}

const archive = (...steps: string[]) => gzipSync(steps.map((step) => `${JSON.stringify({ ts: "2026-12-16T00:00:00.000Z", step, run_id: "W1-T1-1" })}\n`).join(""));
/** Rotated archives as the fleet's state directory holds them; the truncated one cannot be read. */
const ARCHIVES: Record<string, Buffer> = {
  "2026-12-15T00-00-00-000Z": archive("worker.assignment", "run.start", "verdict"),
  "2026-12-16T00-00-00-000Z": archive("worker.attempt", "run.start"),
  "2026-12-17T00-00-00-000Z": archive("worker.lost").subarray(0, 20),
};

/** The evidence the amended record holds, read back through the plan's own parser. */
function landed(shard: string, actions: readonly RedesignAction[]): { text: string; evidence: LedgerEvidenceSpec | undefined } {
  const [action] = actions;
  assert.equal(action?.class, "amend");
  const out = applyRedesignEdit(shard, REL, (action as Extract<RedesignAction, { class: "amend" }>).edit, "0123456789abcdef", "2026-12-17");
  assert.ok("text" in out, JSON.stringify(out));
  return { text: out.text, evidence: parseTasksFromYaml(out.text, REL)[0]!.ledger_evidence };
}

test("W1-T17184 criterion 1: a task held for rows its worker cannot read is amended with the rows the Architect names", async (t) => {
  const shard = held(record());
  const w = world(t, shard, answer({ steps: ["worker.assignment", "worker.attempt"], window_days: 7 }));
  const { actions } = await w.pass();
  assert.equal(w.asked.length, 0, `no person is asked: ${JSON.stringify(w.judged())}`);
  assert.equal(w.prompts.length, 1, "the first answer stands");
  const { text, evidence } = landed(shard, actions);
  assert.deepEqual(evidence, { steps: ["worker.assignment", "worker.attempt"], window_days: 7 });
  assert.match(text, /the refusal above no longer holds it/);
  const missing = w.prompts[0]!.slice(w.prompts[0]!.indexOf("OPERATOR INPUT MISSING"));
  assert.match(missing, /no worker can read[\s\S]*"ledger_evidence":[\s\S]*answer GRILL/, "the remedy comes before GRILL");
  assert.equal(missing.split("\n").at(-1), "run.start verdict worker.assignment worker.attempt", "every step the readable archives hold is offered whole, once");
});

test("W1-T17184 criterion 2: an amendment joins the rows a record names and never removes or shortens one", async (t) => {
  const grown = async (line: string, ask: unknown) => {
    const shard = held(record(line));
    return landed(shard, (await world(t, shard, answer(ask)).pass()).actions).evidence;
  };
  assert.deepEqual(await grown(NAMED, { steps: ["run.start"], window_days: 7 }),
    { steps: ["mount.exploration", "run.start"], window_days: 60 }, "the longer window stays");
  assert.deepEqual(await grown(NAMED, { steps: ["mount.exploration"], window_days: 90 }), { steps: ["mount.exploration"], window_days: 90 });
  assert.deepEqual(await grown('  ledger_evidence: {step_pattern: "^worker\\\\.", run_ids: [W1-T1-1], window_days: 3}\n', { steps: ["run.start"], window_days: 3 }),
    { steps: ["run.start"], step_pattern: "^worker\\.", run_ids: ["W1-T1-1"], window_days: 3 });
  // Rows chosen by run id alone are every step of those runs: a step name would narrow them.
  const refusedWith = async (line: string) => {
    const w = world(t, held(record(line)), answer({ steps: ["run.start"], window_days: 9 }));
    assert.deepEqual((await w.pass()).actions, []);
    return String(w.judged()[0]?.reason);
  };
  assert.match(await refusedWith("  ledger_evidence: {run_ids: [W1-T1-1], window_days: 3}\n"), /already selects every step/);
  assert.match(await refusedWith("  ledger_evidence:\n    steps: [mount.exploration]\n    window_days: 3\n"), /not written on one line/);
});

test("W1-T17184 criterion 3: a step the ledger does not hold, or rows the record already names, release nothing", async (t) => {
  const refusal = async (shard: string, reply: string, archives?: Record<string, Buffer>) => {
    const w = world(t, shard, reply, archives);
    assert.deepEqual((await w.pass()).actions, []);
    assert.equal(w.asked.length, 1, "a person is asked once");
    assert.equal(/LEDGER STEPS could not be read \(no ledger archive could be read\)/.test(w.prompts[0]!), archives !== undefined);
    return String(w.judged()[0]?.reason);
  };
  const real = answer({ steps: ["run.start"], window_days: 7 });
  assert.match(await refusal(held(record()), answer({ steps: ["worker.attempt", "ghost.step"], window_days: 7 })), /the ledger holds no step named ghost\.step;/);
  assert.match(await refusal(held(record(NAMED)), answer({ steps: ["mount.exploration"], window_days: 7 })), /does not supply it/);
  assert.match(await refusal(held(record()), real, {}), /could not be checked \(no ledger archive could be read\)/);
  // Words that promise rows stage nothing, also when the answer changes a proof as well.
  const promised = answer().replace("Measure from the staged rows.", "The daemon supplies ledger evidence for this build.");
  const proof = [{ criterion: 1, proof: "grep: failed calls in docs/forensics/example.md" }];
  assert.match(await refusal(held(record()), promised.replace('"proofs":[]', `"proofs":${JSON.stringify(proof)}`)), /no ledger_evidence field, so nothing would be staged/);
  // The refusal is handed back once, and an answer that then names real rows stands.
  const repaired = world(t, held(record()), [promised, real]);
  assert.deepEqual(landed(held(record()), (await repaired.pass()).actions).evidence, { steps: ["run.start"], window_days: 7 });
  assert.equal(repaired.prompts.length, 2);
  for (const bad of [{ steps: ["a]\n  status: done"], window_days: 7 }, { steps: [], window_days: 7 }, { steps: ["run.start"], window_days: 0.5 }, { steps: ["run.start"] }, ["run.start"], "run.start"]) {
    const w = world(t, held(record()), answer(bad));
    assert.deepEqual((await w.pass()).actions, []);
    assert.equal(w.judged()[0]?.outcome, "unparseable", JSON.stringify(bad));
    assert.match(String(w.judged()[0]?.reason), /ledger_evidence/);
  }
});

test("W1-T17184: an answer that names no rows leaves the record's evidence as it is", async (t) => {
  for (const none of [undefined, null]) {
    const shard = held(record(NAMED));
    const w = world(t, shard, answer(none, ["test/example.test.ts"]));
    assert.deepEqual(landed(shard, (await w.pass()).actions).evidence, { steps: ["mount.exploration"], window_days: 60 });
  }
});
