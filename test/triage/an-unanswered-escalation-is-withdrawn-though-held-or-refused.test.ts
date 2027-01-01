// W1-T18446. Two machine escalations stood past the 30 days after which an unanswered one is withdrawn (W1-T9043): one
// was held by rule 4 on every pass, and the preflight refused the other's first withdrawal, which was never offered again.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout, GardenLandResult } from "#src/lib/gardener.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import {
  MACHINE_JUDGE_REASK_SCALE_MS, MACHINE_JUDGE_STATE_FILE, renderRuledShard, runMachineFilingJudge, type MachineJudgePorts,
} from "#src/lib/machine-filing-judge.js";
import type { SymptomReading } from "#src/lib/mechanical-rulings.js";
import { loadPlan, parseTasksFromYaml } from "#src/lib/plan.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import { makeTempDir } from "#src/lib/tmp.js";

const START = Date.parse("2026-12-22T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const DOC = "docs/ci-friction-remedies.md";
const PR = "https://github.com/acme/remudero/pull/97";
const A = "W1-T9701";
const B = "W1-T9702";
const C = "W1-T9703";
const D = "W1-T9704";
const HIGH = { verdict: "high" as const, confidence: 0.99, reasons: ["requires an operator decision"] };
const iso = (ms: number): string => fixedClock(ms).iso();
const shardOf = (id: string): string => `plan/tasks.d/${id}-x.yaml`;

/** Live and below the rate its own filing recorded, which rule 4 holds; without `filing`, rule 3 releases it. */
const THIN: SymptomReading = { count: 5, windowMs: WEEK, lastSeen: iso(START - HOUR), filing: { count: 59, windowMs: WEEK } };
const LIVE: SymptomReading = { count: 6, windowMs: WEEK, lastSeen: iso(START - HOUR) };

/** A machine record parked for a person `ageDays` before START; `claim` changes its pin. */
function escalated(id: string, ageDays: number, claim = "is recorded"): string {
  const raw = [
    `- id: ${id}`, `  title: "record the remedy for ${id}"`, "  repo: remudero", "  depends_on: []", "  type: implement",
    ...machineShardHeaderLines([DOC]), `  origin: "ci-friction:${id}"`, "  files:", `    - ${DOC}`, "  acceptance:",
    `    - claim: "the remedy for ${id} ${claim}"`, `      proof: "grep: ${id} in ${DOC}"`, "",
  ].join("\n");
  const pin = taskRulingPin({ ...parseTasksFromYaml(raw, shardOf(id))[0]!, verify: "auto" });
  const out = renderRuledShard(raw, shardOf(id), pin, { ...HIGH, action: "escalate", judgedAt: iso(START - ageDays * DAY) });
  assert.ok("contents" in out, "the fixture must carry a valid escalation pin");
  return out.contents;
}

/** Parked records, by age in days. `answer` is what the preflight and the pull request came back with; what it lands merges. */
function world(ages: Record<string, number>, answer: (ids: string[]) => GardenLandResult = () => PR) {
  const plan = makeTempDir("w1-t18446-plan");
  const stateDir = makeTempDir("w1-t18446-state");
  mkdirSync(join(plan, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(plan, "plan", "tasks.yaml"), "[]\n");
  const write = (id: string, text: string) => writeFileSync(join(plan, shardOf(id)), text);
  for (const [id, age] of Object.entries(ages)) write(id, escalated(id, age));
  const load = () => loadPlan(join(plan, "plan", "tasks.yaml"));
  const lands: string[][] = [];
  const pass = async (ms: number, over: Partial<MachineJudgePorts> = {}, lost: string[] = []) => {
    const rows: Array<Record<string, unknown> & { step: string }> = [];
    const report = await runMachineFilingJudge({
      stateDir, plan: load, riskJudge: async () => HIGH, isMerged: () => false,
      operatorRulings: () => () => undefined,
      openWorkspace: (): GardenCheckout => {
        const root = makeTempDir("w1-t18446-landing");
        cpSync(join(plan, "plan"), join(root, "plan"), { recursive: true });
        for (const id of lost) rmSync(join(root, shardOf(id)));
        mkdirSync(join(root, "docs"));
        writeFileSync(join(root, DOC), "# remedies\n");
        return {
          root,
          land: ({ paths }) => {
            const ids = paths.map((p) => /(W1-T\d+)-/.exec(p)![1]!).sort();
            lands.push(ids);
            const result = answer(ids);
            if (typeof result === "string") for (const p of paths) cpSync(join(root, p), join(plan, p));
            return result as string | undefined;
          },
          dispose: () => {},
        };
      },
      prState: () => "merged", stageProposal: () => {},
      log: (step, extra = {}) => void rows.push({ ...extra, step }), clock: fixedClock(ms), ...over,
    });
    return { report, step: (name: string) => rows.filter((r) => r.step === name) };
  };
  const state = () => JSON.parse(readFileSync(join(stateDir, MACHINE_JUDGE_STATE_FILE), "utf8")) as {
    declined?: Record<string, string>; unansweredWithdrawn?: Record<string, string>;
    withdrawalRefused?: Record<string, { pin: string; at: string; count: number }>;
  };
  return { pass, lands, write, state, retirement: (id: string) => load().byId.get(id)?.retirement, task: (id: string) => load().byId.get(id)! };
}

/** The rules' evidence: a symptom per record, and the release writer rule 3 uses. */
const rules = (symptoms: Record<string, SymptomReading>, released: string[] = []): Partial<MachineJudgePorts> => ({
  mechanical: {
    read: () => ({ symptom: (task) => symptoms[task.id], declined: () => false }),
    release: (task) => (released.push(task.id), { code: 0, message: "released", released: true }),
  },
});

const REASON = `the plan preflight refused it: [lint-plan] ✗ ${A}: 1 violation(s)\n  [invariant-unguarded] a guard is missing`;
const refusesA = (ids: string[]): GardenLandResult => (ids.includes(A) ? { refused: [{ path: shardOf(A), reason: REASON, task_ids: [A] }] } : PR);

test("W1-T18446 criterion 1: a record rule 4 holds is withdrawn after 30 unanswered days", async () => {
  const w = world({ [A]: 30, [B]: 29, [C]: 31, [D]: 31 });
  const released: string[] = [];
  const { report, step } = await w.pass(START, {
    ...rules({ [A]: THIN, [B]: THIN, [C]: LIVE, [D]: { ...LIVE, stopped: "its remedy merged" } }, released),
  });
  assert.deepEqual(step("machine_judge.mechanical_ruling").map((r) => [r.task_id, r.verdict]), [[A, "hold"], [B, "hold"], [C, "release"], [D, "retire"]]);
  assert.deepEqual(report.withdrawn, [A]);
  assert.deepEqual(report.held, [B], "the withdrawn record is not also reported as held");
  assert.deepEqual([report.retired, report.proceeded, released], [[D], [C], [C]], "a retire or a release is applied, not the withdrawal");
  assert.deepEqual(step("machine_judge.unanswered_withdrawn").map((r) => [r.task_id, r.age_days]), [[A, 30]]);
  assert.deepEqual([A, B, C, D].map(w.retirement), ["withdrawn", undefined, undefined, "retired"]);
  assert.equal(w.task(C).verify, "auto");
});

test("W1-T18446 criterion 2: a refused withdrawal is offered again after a growing wait", async () => {
  const w = world({ [A]: 39, [B]: 31 }, refusesA);
  const first = await w.pass(START);
  assert.deepEqual([first.report.refused, first.report.unlanded, first.report.withdrawn], [[A], [B], [B]]);
  assert.deepEqual(first.step("machine_judge.refused").map((r) => [r.task_id, r.reason, r.by_preflight, r.unanswered]), [[A, REASON, true, true]]);
  assert.equal(w.state().declined?.[A], undefined, "nobody declined it");
  assert.equal(w.state().unansweredWithdrawn?.[A], undefined, "nothing was withdrawn");
  assert.deepEqual(w.state().withdrawalRefused, { [A]: { pin: taskRulingPin(w.task(A)), at: iso(START), count: 1 } });

  await w.pass(START + HOUR);
  assert.deepEqual(w.lands, [[A, B], [B]], "the next pass lands the other record without it");
  assert.equal(w.retirement(B), "withdrawn");

  let at = START;
  for (const [refusals, wait] of [[2, 1], [3, 2], [4, 4]] as const) {
    const offered = w.lands.length;
    await w.pass(at + wait * MACHINE_JUDGE_REASK_SCALE_MS - 1);
    assert.equal(w.lands.length, offered, `still waiting before refusal ${refusals}`);
    at += wait * MACHINE_JUDGE_REASK_SCALE_MS;
    await w.pass(at);
    assert.deepEqual(w.lands.slice(offered), [[A]]);
    assert.equal(w.state().withdrawalRefused?.[A]?.count, refusals);
  }

  w.write(A, escalated(A, 39, "is written down"));
  await w.pass(at + HOUR);
  assert.deepEqual(w.lands.at(-1), [A], "a changed record does not wait");
  assert.deepEqual(w.state().withdrawalRefused?.[A], { pin: taskRulingPin(w.task(A)), at: iso(at + HOUR), count: 1 });
});

test("W1-T18446 criterion 3: invariant:operator-rulings-hold", async () => {
  const w = world({ [A]: 31, [B]: 31, [C]: 31 });
  const held = rules({ [A]: THIN, [B]: THIN, [C]: THIN });
  const unreadable = await w.pass(START, { ...held, operatorRulings: () => { throw new Error("ruling store unavailable"); } });
  assert.deepEqual([unreadable.report.withdrawn, unreadable.report.held, w.lands], [undefined, [A, B, C], []]);
  const skipped = unreadable.step("machine_judge.withdraw_skipped");
  assert.deepEqual(skipped.map((r) => r.task_ids), [[A, B, C]]);
  assert.match(String(skipped[0]!.reason), /ruling store unavailable/);

  const ruled: Record<string, string> = { [A]: iso(START - 31 * DAY), [B]: iso(START - 32 * DAY) };
  const { report } = await w.pass(START, { ...held, operatorRulings: () => (id) => ruled[id] });
  assert.deepEqual(report.withdrawn, [B, C], "a ruling older than the escalation did not answer it");
  assert.deepEqual([report.held, w.retirement(A)], [[A], undefined]);

  // Its pull request opens and the operator closes it, so main never carries the withdrawal.
  const closed = world({ [A]: 31 }, () => ({ opened: PR, refused: [] }));
  assert.equal((await closed.pass(START, held)).report.prUrl, PR);
  const after = await closed.pass(START + 60 * DAY, { ...held, prState: () => "closed" });
  assert.equal(closed.state().declined?.[A], taskRulingPin(closed.task(A)));
  assert.deepEqual([after.report.withdrawn, closed.lands], [undefined, [[A]]], "a judge pull request the operator closed is a decline");
});

test("a held record whose withdrawal is refused is still held, and is withdrawn once a landing takes it", async () => {
  let refuse = true;
  const w = world({ [A]: 31 }, (ids) => (refuse ? refusesA(ids) : PR));
  const held = rules({ [A]: THIN });
  const first = await w.pass(START, held);
  assert.deepEqual([first.report.held, first.report.withdrawn, first.report.refused], [[A], [], [A]]);
  refuse = false;
  const second = await w.pass(START + MACHINE_JUDGE_REASK_SCALE_MS, held);
  assert.deepEqual([second.report.held, second.report.withdrawn, w.retirement(A)], [[], [A], "withdrawn"]);
  assert.deepEqual(w.state().withdrawalRefused, {}, "the refusals in a row end with the landing");
});

test("a withdrawal refused before the landing waits in the same way", async () => {
  const w = world({ [A]: 31 });
  const first = await w.pass(START, {}, [A]);
  assert.match(String(first.step("machine_judge.refused")[0]?.reason), /absent from the landing tree/);
  assert.equal(w.state().declined?.[A], undefined);
  assert.deepEqual((await w.pass(START + HOUR)).report.withdrawn, undefined);
  assert.deepEqual((await w.pass(START + MACHINE_JUDGE_REASK_SCALE_MS)).report.withdrawn, [A]);
});
