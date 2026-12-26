import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { MACHINE_JUDGE_STATE_FILE, recordOperatorRelease, runMachineFilingJudge, type MachineJudgePorts, type MechanicalPort } from "#src/lib/machine-filing-judge.js";
import { mechanicalRuling, type MechanicalDecision, type MechanicalEvidence, type SymptomReading } from "#src/lib/mechanical-rulings.js";
import { loadPlan, type Task } from "#src/lib/plan.js";
import type { RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { approveParkedTask, productionMechanicalPort } from "#test/helpers/run-task-test.js";

const START = Date.parse("2026-12-01T00:00:00Z");
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const iso = (ms: number): string => fixedClock(ms).iso();
const HIGH: RiskJudgeVerdict = { verdict: "high", confidence: 0.9, reasons: ["needs a person"] };

interface Spec { id: string; files?: string[]; title?: string; risk?: "high"; rationale?: string }
interface JudgeState { mechanicalHeld?: Record<string, number>; mechanicalHeldSince?: Record<string, string>; [key: string]: unknown }

/** Machine-filed `verify: human` records of one family, a clock the test moves, and the real release writer. */
function bed(t: TestContext, specs: Spec[]) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-release-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "plan", "tasks.d");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const path = (id: string) => join(dir, `${id}-record.yaml`);
  for (const spec of specs) {
    const files = spec.files ?? ["test/triage/x.test.ts"];
    writeFileSync(path(spec.id), [
      `- id: ${spec.id}`, `  title: ${JSON.stringify(spec.title ?? "stop the recurring failure")}`, "  repo: remudero", "  depends_on: []", "  type: implement",
      ...machineShardHeaderLines(files).map((l) => (l.startsWith("  risk:") ? `  risk: ${spec.risk ?? "low"}` : l)),
      `  origin: scout:${spec.id}.failed`, ...(spec.rationale === undefined ? [] : ["  rationale: |", `    ${spec.rationale}`]),
      "  files:", ...files.map((f) => `    - ${f}`),
      "  acceptance:", "    - claim: the failure stops", `      proof: 'grep: stop in ${files[0]}'`, "",
    ].join("\n"));
  }
  const ledgerPath = join(root, "ledger.ndjson");
  const statePath = join(root, MACHINE_JUDGE_STATE_FILE);
  const symptoms = new Map<string, SymptomReading>();
  const logs: { step: string; extra?: Record<string, unknown> }[] = [];
  const proposals: { id: string }[] = [];
  const now = { ms: START };
  const asked: string[] = [];
  const answer: { verdict: RiskJudgeVerdict | "unavailable" } = { verdict: HIGH };
  const mechanical: MechanicalPort = {
    read: () => ({ symptom: (task) => symptoms.get(task.id), declined: () => false }),
    release: (task, provenance) => approveParkedTask(task.id, {
      plan: { tasks: [task], byId: new Map([[task.id, task]]) }, ledgerPath, runId: "held-release-test", provenance: { ...provenance },
    }),
  };
  const ports = (): MachineJudgePorts => ({
    stateDir: root, writeRoot: root, plan: () => loadPlan(join(root, "plan", "tasks.yaml")),
    riskJudge: async (input) => {
      asked.push(input.planContext.taskId ?? "unnamed");
      if (answer.verdict === "unavailable") throw new Error("no model answers");
      return answer.verdict;
    },
    gardenRecord: () => ({ alpha: 3, beta: 1 }), isMerged: () => false,
    stageProposal: (p) => { proposals.push(p); }, log: (step, extra) => { logs.push({ step, extra }); }, clock: fixedClock(now.ms), mechanical,
  });
  const state = (): JudgeState => JSON.parse(readFileSync(statePath, "utf8")) as JudgeState;
  return {
    root, path, ledgerPath, symptoms, logs, proposals, asked, answer, mechanical, state,
    seed: (s: JudgeState) => writeFileSync(statePath, JSON.stringify(s)),
    since: (id: string) => state().mechanicalHeldSince?.[id],
    /** One pass at `ms`; `over` replaces ports, as a broken or differently wired daemon would. */
    at: (ms: number, over: Partial<MachineJudgePorts> = {}) => { now.ms = ms; logs.length = 0; return runMachineFilingJudge({ ...ports(), ...over }); },
    task: (id: string) => loadPlan(join(root, "plan", "tasks.yaml")).byId.get(id)!,
    text: (id: string) => readFileSync(path(id), "utf8"),
    ruling: (id: string) => logs.find((l) => l.step === "machine_judge.mechanical_ruling" && l.extra?.task_id === id)?.extra,
    releases: () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.step === "ratify.approved"),
  };
}

/** Below its own filing count of 59 a week, and last seen an hour before `nowMs`. */
const belowFiling = (nowMs: number, count = 56): SymptomReading =>
  ({ count, windowMs: WEEK, lastSeen: iso(nowMs - HOUR), filing: { count: 59, windowMs: WEEK } });

const ID = "W1-T9501";
const RECORD = { id: "W1-T1", files: ["docs/x.md"], origin: "scout:x", title: "t", risk: "low" as const };
const evidence = (symptom: SymptomReading, extra: Partial<MechanicalEvidence> = {}): MechanicalEvidence =>
  ({ operatorReleased: false, shipped: false, declined: false, symptom, familyCounts: [symptom.count], ...extra });

test("W1-T19023 criterion 1: a record held only for its own filing count is released after a whole window of recurrence", async (t) => {
  const f = bed(t, [{ id: ID }]);
  f.symptoms.set(ID, belowFiling(START));
  assert.deepEqual((await f.at(START)).held, [ID]);
  assert.deepEqual([f.ruling(ID)?.rule, f.ruling(ID)?.verdict, f.ruling(ID)?.held_since, f.ruling(ID)?.count], [4, "hold", iso(START), 56]);
  f.symptoms.set(ID, belowFiling(START + WEEK - 1));
  assert.deepEqual((await f.at(START + WEEK - 1)).held, [ID], "one millisecond short of the window is still a hold");
  assert.equal(f.task(ID).verify, "human");

  f.symptoms.set(ID, belowFiling(START + WEEK));
  const report = await f.at(START + WEEK);
  assert.deepEqual([report.proceeded, report.held], [[ID], undefined]);
  assert.equal(f.task(ID).verify, "auto");
  assert.equal(f.task(ID).risk_ruling?.verdict, "rule-3-low-privilege");
  assert.deepEqual(f.asked, [], "rule 3 decides a low-risk record with no model call");
  assert.deepEqual([f.ruling(ID)?.rule, f.ruling(ID)?.verdict, f.ruling(ID)?.held_ms, f.ruling(ID)?.count], [3, "release", WEEK, 56]);
  const said = /held 7 day\(s\) and still recurring, it is below the 59 occurrence\(s\) per 7 day\(s\) its own filing recorded and below no other bound/;
  assert.match(String(f.ruling(ID)?.evidence), said);
  assert.equal(f.releases().length, 1);
  assert.match(String(f.releases()[0]!.evidence), said);
  assert.match(String(f.releases()[0]!.evidence), /56 occurrence\(s\) across 7 day\(s\)/);

  assert.equal(f.since(ID), iso(START), "a landing that fails is tried again on the next pass, not a window later");
  await f.at(START + WEEK + HOUR);
  assert.equal(f.since(ID), undefined, "the start goes when the plan reads the record as released");
});

test("a risk: high record that outlasts its hold is ruled by the risk judge, asked again until it answers", async (t) => {
  const f = bed(t, [{ id: ID, risk: "high" }]);
  f.symptoms.set(ID, belowFiling(START));
  await f.at(START);
  assert.deepEqual(f.asked, [], "a held record is not judged");
  f.symptoms.set(ID, belowFiling(START + WEEK));
  f.answer.verdict = "unavailable";
  assert.deepEqual((await f.at(START + WEEK)).unavailable, [ID]);
  assert.equal(f.since(ID), iso(START), "no answer does not end the hold, so the next pass asks again");
  f.answer.verdict = HIGH;
  const report = await f.at(START + WEEK + HOUR);
  assert.deepEqual([report.escalated, report.proceeded, report.held], [[ID], [], undefined]);
  assert.equal(f.task(ID).verify, "human");
  assert.equal(f.task(ID).risk_ruling?.action, "escalate");
  assert.deepEqual(f.proposals.map((p) => p.id), [`machine-judge:${ID}`]);

  // The escalation ended that hold: the next one starts its own window, and says so.
  await f.at(START + WEEK + 2 * HOUR);
  assert.equal(f.since(ID), iso(START + WEEK + 2 * HOUR));
  assert.equal(f.ruling(ID)?.held_since, iso(START + WEEK + 2 * HOUR));
  await f.at(START + WEEK + 3 * HOUR);
  assert.equal(f.since(ID), iso(START + WEEK + 2 * HOUR), "an escalation older than the hold does not end it");
  assert.equal(f.ruling(ID), undefined);
});

test("W1-T19023 criterion 2: the time a hold began survives from pass to pass", async (t) => {
  const f = bed(t, [{ id: ID }]);
  f.symptoms.set(ID, belowFiling(START));
  // The state file's shape today: a bare count, with no start.
  f.seed({ mechanicalHeld: { [ID]: 56 } });
  await f.at(START);
  assert.equal(f.since(ID), iso(START), "a bare count starts its window at the first pass that reads it");
  assert.equal(f.ruling(ID)?.held_since, iso(START), "and a start is always ledgered");
  assert.deepEqual(f.state().mechanicalHeld, { [ID]: 56 }, "the count keeps the shape an older daemon reads");
  await f.at(START + HOUR);
  assert.equal(f.ruling(ID), undefined, "an unmoved hold is not ledgered again");

  // The count moves: a new row, the same start.
  f.symptoms.set(ID, belowFiling(START + 2 * HOUR, 40));
  await f.at(START + 2 * HOUR);
  assert.deepEqual([f.ruling(ID)?.count, f.ruling(ID)?.held_since], [40, iso(START)]);

  const unread: Partial<MachineJudgePorts>[] = [
    { mechanical: undefined },
    { mechanical: { ...f.mechanical, read: () => { throw new Error("ledger union unreadable"); } } },
    { mechanical: { ...f.mechanical, read: () => ({ symptom: () => { throw new Error("step rows unreadable"); }, declined: () => false }) } },
    { excludeFamilies: ["scout"] },
    // An ops record is absent from the plan while its catalog is unread, and held out while its checkout is unknown.
    { plan: () => ({ tasks: [], byId: new Map() }), ops: () => ({ ids: new Set<string>(), refusal: "absent" }) },
    { opsHeld: () => new Set([ID]) },
  ];
  f.answer.verdict = "unavailable";
  for (const [i, over] of unread.entries()) {
    await f.at(START + (3 + i) * HOUR, over);
    assert.equal(f.since(ID), iso(START), `pass ${i} rules on nothing and keeps the start`);
  }
  await assert.rejects(f.at(START + 10 * HOUR, { plan: () => { throw new Error("no plan"); } }), /no plan/);
  assert.equal(f.since(ID), iso(START));
});

test("a hold's start is on disk before the rest of its first pass can fail", async (t) => {
  const f = bed(t, [{ id: ID }, { id: "W1-T9502", title: "a record no rule decides" }]);
  f.symptoms.set(ID, belowFiling(START));
  await assert.rejects(f.at(START, { gardenRecord: () => { throw new Error("no family record"); } }), /no family record/);
  assert.equal(f.since(ID), iso(START));
  assert.equal(f.ruling(ID)?.held_since, iso(START));
});

test("a start that is unreadable or in the future begins again, with a row", async (t) => {
  const f = bed(t, [{ id: ID }]);
  f.symptoms.set(ID, belowFiling(START));
  for (const bad of ["not a time", iso(START + 1)]) {
    f.seed({ mechanicalHeld: { [ID]: 56 }, mechanicalHeldSince: { [ID]: bad } });
    await f.at(START);
    assert.equal(f.since(ID), iso(START), bad);
    assert.equal(f.ruling(ID)?.held_since, iso(START), bad);
  }
});

test("the start goes when the hold ends", async (t) => {
  const old = { [ID]: iso(START - HOUR) };
  const ends: Record<string, (f: ReturnType<typeof bed>) => Partial<MachineJudgePorts>> = {
    retired: (f) => { writeFileSync(f.path(ID), f.text(ID).replace("  status: queued", "  status: blocked\n  retirement: retired")); return {}; },
    "released by the operator": (f) => { recordOperatorRelease(f.root, f.task(ID), iso(START)); return {}; },
    "edited onto a privileged path": (f) => { writeFileSync(f.path(ID), f.text(ID).replaceAll("test/triage/x.test.ts", "deploy/x.sh")); return {}; },
    gone: (f) => { rmSync(f.path(ID)); return {}; },
    "released, and the operator closed the pull request": (f) => {
      f.seed({ mechanicalHeldSince: old, pending: { prUrl: "https://github.com/acme/remudero/pull/1", ids: [ID] } });
      return { prState: () => "closed" };
    },
  };
  for (const [name, end] of Object.entries(ends)) {
    const f = bed(t, [{ id: ID }]);
    f.symptoms.set(ID, belowFiling(START));
    f.seed({ mechanicalHeldSince: old });
    await f.at(START, end(f));
    assert.equal(f.since(ID), undefined, name);
  }
});

test("W1-T19023 criterion 3: a record below the median of its family stays held", async (t) => {
  const f = bed(t, [{ id: ID }, { id: "W1-T9502", risk: "high" }, { id: "W1-T9503", risk: "high" }]);
  const later = START + 3 * WEEK;
  for (const id of ["W1-T9502", "W1-T9503"]) f.symptoms.set(id, { count: 90, windowMs: WEEK, lastSeen: iso(later - HOUR) });
  // Below both bounds: the filing count is not the only reason, so no length of hold releases it.
  f.symptoms.set(ID, belowFiling(later));
  f.seed({ mechanicalHeld: { [ID]: 56 }, mechanicalHeldSince: { [ID]: iso(START) } });
  const report = await f.at(later);
  assert.deepEqual([report.held, report.proceeded], [[ID], []]);
  assert.equal(f.task(ID).verify, "human");
  const hold = { sinceMs: START, nowMs: later };
  const cases = {
    "below both": evidence(belowFiling(later), { familyCounts: [56, 90, 90], hold }),
    "below the median alone": evidence({ ...belowFiling(later), filing: undefined }, { familyCounts: [56, 90, 90], hold }),
    "no family count was read": evidence(belowFiling(later), { familyCounts: [], hold }),
  };
  for (const [name, e] of Object.entries(cases)) assert.equal((mechanicalRuling(RECORD, e) as MechanicalDecision).verdict, "hold", name);
});

test("W1-T19023 criterion 4: a record not seen since its hold began stays held", async (t) => {
  const f = bed(t, [{ id: ID }]);
  const later = START + 3 * WEEK;
  const seen: Record<string, string | undefined> = {
    "before the hold": iso(START - HOUR), "at the instant it began": iso(START), "no time recorded": undefined, "an unreadable time": "not a time",
  };
  for (const [name, lastSeen] of Object.entries(seen)) {
    f.symptoms.set(ID, { ...belowFiling(later), lastSeen });
    f.seed({ mechanicalHeld: { [ID]: 56 }, mechanicalHeldSince: { [ID]: iso(START) } });
    const report = await f.at(later);
    assert.deepEqual([report.held, report.proceeded], [[ID], []], name);
  }
  assert.equal(f.task(ID).verify, "human");
});

test("W1-T19023 criterion 5: a gate or privileged record still goes to a person", async (t) => {
  const records: Spec[] = [
    { id: "W1-T9511", files: ["deploy/x.sh"] },
    { id: "W1-T9512", files: ["scripts/merge-queue-canary.mjs"] },
    { id: "W1-T9513", title: "stop the CodeQL Analyze refusals" },
  ];
  const f = bed(t, records);
  const later = START + 3 * WEEK;
  for (const { id } of records) f.symptoms.set(id, belowFiling(later));
  f.seed({ mechanicalHeldSince: Object.fromEntries(records.map(({ id }) => [id, iso(START)])) });
  const report = await f.at(later);
  assert.deepEqual([report.escalated, report.proceeded, report.held], [records.map((r) => r.id), [], undefined]);
  assert.deepEqual(f.proposals.map((p) => p.id), records.map((r) => `machine-judge:${r.id}`), "one ask each");
  for (const { id } of records) {
    assert.equal(f.task(id).verify, "human");
    assert.equal(f.task(id).risk_ruling?.action, "escalate");
    assert.equal(f.ruling(id), undefined, "no rule decides it");
  }
});

test("the production port's own window and last-seen time decide the release", async (t) => {
  const f = bed(t, [{ id: ID, rationale: "The ledger step landed rows in both halves of the trailing 7 days: 6 in the older half, 4 in the newer." }]);
  const later = START + WEEK + HOUR;
  const rows = [START - HOUR, START + HOUR, later - 2 * HOUR].map((ms) => JSON.stringify({ step: `${ID}.failed`, ts: iso(ms) }));
  writeFileSync(f.ledgerPath, `${rows.join("\n")}\n`);
  const at = (ms: number) => f.at(ms, { mechanical: { ...productionMechanicalPort({ repoRoot: f.root, stateDir: f.root, clock: fixedClock(ms) }), release: f.mechanical.release } });
  assert.deepEqual((await at(START)).held, [ID]);
  assert.deepEqual((await at(later)).proceeded, [ID]);
  assert.match(String(f.ruling(ID)?.evidence), new RegExp(`2 occurrence\\(s\\) across 7 day\\(s\\), last seen ${iso(later - 2 * HOUR)}.*below the 10 occurrence`));
});

test("a record whose family thins to its own level is released once its hold is a window old", () => {
  const task: Pick<Task, "id" | "files" | "origin" | "title" | "risk"> = RECORD;
  const nowMs = START + WEEK;
  const ruling = mechanicalRuling(task, evidence(belowFiling(nowMs), { familyCounts: [56, 40], hold: { sinceMs: START, nowMs } })) as MechanicalDecision;
  assert.deepEqual([ruling.rule, ruling.verdict, ruling.heldMs, ruling.count], [3, "release", WEEK, 56]);
});
