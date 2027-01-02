import assert from "node:assert/strict";
import { test } from "node:test";

import { seededRandom } from "#src/lib/knowledge-value.js";
import {
  buildSkillEffectivenessReport,
  harmExcessPValue,
  harmExcessPValueAcross,
  renderSkillEffectivenessReport,
  SKILL_EFFECTIVENESS_HARM_ALPHA,
  skillLifecycleProposalForReport,
  type SkillEffectivenessReport,
} from "#src/lib/skill-workshop.js";
import { SKILL_ARM_EPOCH, TASK_ARM_UNIT, taskArmWithheld } from "#src/lib/task-arm.js";

// W1-T20809: a staged retirement turns a skill's arms round, from 75% of tasks offered to 25%. Most offered runs are then old and
// most controls new, so pooling them charged the skill with every change over time. The fall in every build's cost did that to
// proof-preflight.

type Row = Record<string, unknown>;
type Outcome = { verdict?: string; cost?: number };

const SKILL = "dated-skill";
const DAY = 86_400_000;
/** A Monday. */
const MONDAY = Date.parse("2026-12-07T00:00:00.000Z");
const WEEK = 7 * DAY;
const drawnWithheld = (taskId: string, epoch: string = SKILL_ARM_EPOCH) => taskArmWithheld({ taskId, unit: SKILL, share: 0.25, epoch });

/** `tasks` consecutive tasks over one week from `from`, offered by the real draw; `turned` is a staged retirement. */
function weekOf(name: string, from: number, tasks: number, turned: boolean, outcome: (offered: boolean, i: number, seenInArm: number) => Outcome,
  epoch: string = SKILL_ARM_EPOCH): Row[] {
  const seen = { true: 0, false: 0 };
  return Array.from({ length: tasks }, (_, i) => {
    const taskId = `${name}-${i}`;
    const offered = drawnWithheld(taskId, epoch) === turned;
    const { verdict = "merged", cost } = outcome(offered, i, seen[`${offered}`]++);
    const ts = new Date(from + Math.floor(i * WEEK / tasks)).toISOString();
    return [
      { step: "skills.selection", run_id: taskId, task_id: taskId, task_type: "implement", ts, approved_eligible_names: [SKILL],
        selected_names: offered ? [SKILL] : [], withheld_names: offered ? [] : [SKILL], arm_unit: TASK_ARM_UNIT, arm_epoch: epoch },
      { step: "verdict", run_id: taskId, task_id: taskId, ts, verdict, ...(cost === undefined ? {} : { total_cost_usd: cost }) },
    ];
  }).flat();
}
const judge = (...rows: Row[][]): SkillEffectivenessReport => buildSkillEffectivenessReport(rows.flat(), SKILL);
const costs = (base: number) => (_offered: boolean, i: number): Outcome => ({ cost: base + (i % 7) * 0.1 });

test("W1-T20809: a fall in cost over time is not counted against a skill whose offered share changed", () => {
  // Every build costs about 3 USD in the first week and 1.5 in the second, offered or not. A retirement is staged between them.
  const report = judge(weekOf("dear", MONDAY, 120, false, costs(3)), weekOf("cheap", MONDAY + WEEK, 120, true, costs(1.5)));
  assert.ok(report.selected.cost_per_merged_pr! > report.control.cost_per_merged_pr! + 0.5, "precondition: pooled, the offered arm looks dearer");
  assert.ok(report.cost_difference_lower_bound_usd !== null && report.cost_difference_lower_bound_usd <= 0, `${report.cost_difference_lower_bound_usd}`);
  assert.notEqual(report.status, "RETIRE-CANDIDATE");
  // The share can also turn in the middle of one week, and a cost can fall between two weeks of one share.
  const turned = judge(weekOf("dear", MONDAY, 120, false, costs(3)), weekOf("cheap", MONDAY + DAY / 2, 120, true, costs(1.5)));
  assert.equal(turned.periods.filter((p) => p.week === "2026-12-07").length, 2);
  assert.notEqual(turned.basis, "costs-more-than-it-saves");
  assert.deepEqual(judge([...weekOf("dear", MONDAY, 120, false, costs(3)), ...weekOf("cheap", MONDAY + WEEK, 120, true, costs(1.5))].reverse()), report);
});

test("W1-T20809: a skill that costs more in every period is still proposed for retirement", () => {
  const dearer = (base: number) => (offered: boolean, i: number): Outcome => ({ cost: base + (offered ? 1 : 0) + (i % 7) * 0.1 });
  const report = judge(weekOf("dear", MONDAY, 120, false, dearer(3)), weekOf("cheap", MONDAY + WEEK, 120, true, dearer(1.5)));
  assert.equal(report.basis, "costs-more-than-it-saves");
  assert.equal(report.status, "RETIRE-CANDIDATE");
  assert.ok(Math.abs(report.cost_difference_lower_bound_usd! - 1) < 0.2, `near the 1 USD it really adds: ${report.cost_difference_lower_bound_usd}`);
  // The other way round: a rise over time hides a dearer skill from a pooled comparison, and not from this one.
  const rising = judge(weekOf("cheap", MONDAY, 120, false, dearer(1.5)), weekOf("dear", MONDAY + WEEK, 120, true, dearer(3)));
  assert.ok(rising.selected.cost_per_merged_pr! < rising.control.cost_per_merged_pr! + 1, "precondition: pooled, it looks cheaper than it is");
  assert.equal(rising.basis, "costs-more-than-it-saves");
});

test("W1-T20809: merge share and harm are compared inside one period", () => {
  // The fleet merged nothing in the first week and everything in the second. The skill changes neither.
  const all = (verdict: string) => (): Outcome => ({ verdict });
  const merges = judge(weekOf("bad", MONDAY, 120, false, all("no_diff")), weekOf("good", MONDAY + WEEK, 120, true, all("merged")));
  assert.ok(merges.selected.merged_runs / merges.selected.terminal_runs < 0.4 && merges.control.merged_runs / merges.control.terminal_runs > 0.6);
  const inPeriod = merges.periods.map((p) => Math.min(p.selected.terminal_runs, p.control.terminal_runs));
  assert.equal(merges.merge_difference.pairs, inPeriod[0]! + inPeriod[1]!);
  assert.equal(merges.merge_difference.pValue, 1, "no pair of one period differs");
  // A control that merges where the offered run of its own period does not still counts.
  const worse = (offered: boolean): Outcome => ({ verdict: offered ? "no_diff" : "merged" });
  assert.equal(judge(weekOf("w1", MONDAY, 120, false, worse), weekOf("w2", MONDAY + WEEK, 120, true, worse)).basis, "not-better-than-control");

  // Three in ten runs failed in the first week, in both arms, and none in the second.
  const failing = (_offered: boolean, _i: number, n: number): Outcome => ({ verdict: n % 10 < 3 ? "failed" : "merged" });
  const harm = judge(weekOf("bad", MONDAY, 120, false, failing), weekOf("good", MONDAY + WEEK, 120, true, all("merged")));
  assert.ok(harmExcessPValue(harm.selected, harm.control) < SKILL_EFFECTIVENESS_HARM_ALPHA, "precondition: pooled, the skill looks harmful");
  assert.ok(harmExcessPValueAcross(harm.periods) > SKILL_EFFECTIVENESS_HARM_ALPHA);
  assert.notEqual(harm.basis, "named-harm-signal");
  const harmful = (offered: boolean, _i: number, n: number): Outcome => ({ verdict: offered && n % 10 < 3 ? "failed" : "merged" });
  assert.equal(judge(weekOf("h1", MONDAY, 120, false, harmful), weekOf("h2", MONDAY + WEEK, 120, true, harmful)).basis, "named-harm-signal");
});

test("pairs are read in the order their runs enrolled, not one period after the other", () => {
  // Two shares overlap in one week: in one the skill always wins its pair, in the other it always loses. Read period by period, the
  // first share's wins alone would settle the comparison before a single loss was seen.
  const wins = (offered: boolean): Outcome => ({ verdict: offered ? "merged" : "no_diff" });
  const loses = (offered: boolean): Outcome => ({ verdict: offered ? "no_diff" : "merged" });
  const report = judge(weekOf("wins", MONDAY, 120, false, wins), weekOf("loses", MONDAY, 120, true, loses));
  assert.ok(report.merge_difference.pairs > 40);
  assert.ok(report.merge_difference.lower < 0 && report.merge_difference.upper > 0, JSON.stringify(report.merge_difference));
  assert.equal(judge(weekOf("wins", MONDAY, 120, false, wins)).merge_difference.lower > 0, true, "the wins alone do settle it");
});

test("the harm test over several periods is the exact chance of their summed harm", () => {
  const arm = (harmful: number, runs: number) => ({ observed_eligible_runs: runs, terminal_runs: runs, pending_merge_runs: 0, merged_runs: 0,
    harmful_terminal_runs: harmful, outcomes: {} });
  // Two periods of 2 against 2 with 2 failures: the selected arm holds 0, 1 or 2 of them with chance 1/6, 4/6 and 1/6. At least 3
  // of the 4 is 2 and then 1 or 2, or 1 and then 2: 1/6 * 5/6 + 4/6 * 1/6.
  const both = [{ selected: arm(2, 2), control: arm(0, 2) }, { selected: arm(1, 2), control: arm(1, 2) }];
  assert.ok(Math.abs(harmExcessPValueAcross(both) - 9 / 36) < 1e-12, `${harmExcessPValueAcross(both)}`);
  assert.equal(harmExcessPValueAcross([...both, { selected: arm(5, 5), control: arm(0, 0) }]), harmExcessPValueAcross(both), "an empty arm says nothing");
  assert.equal(harmExcessPValueAcross([]), 1);
});

test("W1-T20809: the report shows both arms of every period", () => {
  const rows = [weekOf("dear", MONDAY, 60, false, costs(3)), weekOf("cheap", MONDAY + WEEK, 60, true, costs(1.5)),
    // A week in which every task drew the same arm.
    weekOf("alone", MONDAY + 2 * WEEK, 60, false, costs(1)).filter((row) => !drawnWithheld(String(row.task_id)))];
  const report = judge(...rows);
  const rendered = renderSkillEffectivenessReport(report);
  assert.deepEqual(report.periods.map((p) => [p.week, p.offered_share]), [["2026-12-07", 0.75], ["2026-12-14", 0.25], ["2026-12-21", 0.75]]);
  for (const p of report.periods) {
    const line = rendered.split("\n").find((l) => l.startsWith(`period week of ${p.week}, offered share ${p.offered_share}: `));
    assert.ok(line, `${p.week}\n${rendered}`);
    for (const [name, arm] of [["selected", p.selected], ["control", p.control]] as const) {
      assert.ok(line.includes(`${name} runs=${arm.terminal_runs} merged=${arm.merged_runs} harmful=0 cost_usd=${arm.cost_usd.toFixed(2)}`), line);
    }
    assert.equal(line.includes("left out, no terminal run in the control arm"), p.week === "2026-12-21", line);
  }
  const compared = report.periods.slice(0, 2);
  const runs = (arm: "selected" | "control") => compared.reduce((sum, p) => sum + p[arm].terminal_runs, 0);
  assert.ok(rendered.includes(`2 of 3 period(s) have terminal runs in both arms, with ${runs("selected")} selected and ${runs("control")} control`));
  assert.equal(report.merge_difference.pairs, compared.reduce((sum, p) => sum + Math.min(p.selected.terminal_runs, p.control.terminal_runs), 0));

  // Many runs in each arm, and none of them beside a control of its own dates: nothing is compared.
  const apart = judge(weekOf("one", MONDAY, 60, false, costs(3)).filter((row) => !drawnWithheld(String(row.task_id))),
    weekOf("two", MONDAY + WEEK, 60, true, costs(1)).filter((row) => !drawnWithheld(String(row.task_id))));
  assert.ok(apart.selected.terminal_runs > 20 && apart.control.terminal_runs > 20);
  assert.equal(apart.basis, "below-horizon");
  assert.equal(apart.cost_difference_lower_bound_usd, null);
  const proposed = skillLifecycleProposalForReport(apart, ".claude/skills");
  assert.equal(proposed.ok, false);
});

test("W1-T20809: the arms come from the recorded draw and epochs stay apart", () => {
  const older = "an-older-epoch";
  const old = weekOf("old", MONDAY - WEEK, 60, false, () => ({ verdict: "failed", cost: 50 }), older);
  const now = [...weekOf("dear", MONDAY, 60, false, costs(3)), ...weekOf("cheap", MONDAY + WEEK, 60, true, costs(1.5))];
  const report = judge(old, now);
  assert.equal(report.arm_epoch, SKILL_ARM_EPOCH);
  assert.equal(report.assignment, "randomized");
  assert.deepEqual(report.apart, [{ design: older, eligible_runs: 60, terminal_runs: 60 }]);
  const offered = now.filter((row) => row.step === "skills.selection" && (row.withheld_names as string[]).length === 0).length;
  assert.equal(report.selected.observed_eligible_runs, offered, "the recorded arm, not the one a fresh draw gives");
  assert.equal(report.control.observed_eligible_runs, 120 - offered);
  assert.equal(report.selected.harmful_terminal_runs + report.control.harmful_terminal_runs, 0, "no run of the older epoch is in an arm");
});

test("a row that names no task is compared only with others like it", () => {
  const rows = weekOf("dear", MONDAY, 60, false, costs(3));
  const unnamed = weekOf("cheap", MONDAY, 60, true, costs(1.5)).map(({ task_id: _task, ...row }) => row);
  const untimed = weekOf("when", MONDAY, 12, false, costs(1)).map(({ ts: _ts, ...row }) => row);
  const report = judge(rows, unnamed, untimed);
  assert.deepEqual(report.periods.map((p) => [p.week, p.offered_share]).sort(), [["2026-12-07", 0.75], ["2026-12-07", null], [null, 0.75]].sort());
  assert.match(renderSkillEffectivenessReport(report), /^period week of 2026-12-07, offered share unrecorded: /m);
  assert.match(renderSkillEffectivenessReport(report), /^period of undated or run-keyed rows, offered share 0\.75: /m);
});

test("a skill with no effect is seldom retired on cost, however often its share turns and costs move", (t) => {
  const random = seededRandom(20809);
  const trials = 200;
  let retired = 0;
  for (let trial = 0; trial < trials; trial++) {
    const weeks = Array.from({ length: 4 }, (_, week) => {
      const level = 1 + 3 * random(), mergeShare = 0.5 + 0.5 * random();
      return weekOf(`t${trial}-w${week}`, MONDAY + week * WEEK, 100, week >= 2, () => ({
        cost: level * -Math.log(1 - random()), verdict: random() < mergeShare ? "merged" : "no_diff" }));
    });
    const bound = judge(...weeks).cost_difference_lower_bound_usd;
    if (bound !== null && bound > 0) retired++;
  }
  t.diagnostic(`${retired}/${trials} null trials had a positive bound`);
  assert.ok(retired / trials <= 0.08, `${retired}/${trials}`);
});
