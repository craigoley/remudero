import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDigestCadenceReport } from "#src/lib/digest.js";
import {
  deriveJudgeCalibration, emptyJudgeVerdictFold, finishJudgeCalibration, foldJudgeVerdictRow, judgeCalibrationRow, judgeVerdictFoldFromJson, judgeVerdictFoldToJson,
} from "#src/lib/judge-calibration.js";
import { emptyRiskStopFold, foldRiskStopRow, riskStopReport, riskStopWeekLine } from "#src/lib/risk-judge-week.js";

const FIRST = "2026-12-14T00:00:00.000Z"; // a Monday
const SUNDAY = "2026-12-20T23:59:59.000Z";
const SECOND = "2026-12-22T08:00:00.000Z";

const label = (n: number, value: string, ts = SECOND, source = "main_check") => ({
  step: "risk_judge.stop_checked", ts, pull_request: `acme/app#${n}`, label: value, decided_by: source,
});
const ruling = (action: string, ts = SECOND, more: Record<string, unknown> = {}) => ({
  step: "risk_judge.decision", ts, action, verdict: action === "escalate" ? "high" : "low", model: "judge", head_sha: "a".repeat(40), ...more,
});
const options = { asOf: SECOND, labels: { labels: [] } };

test("W1-T19187 criterion 1: each week shows its share of false alarms beside the counts behind it", () => {
  const report = deriveJudgeCalibration([
    ruling("escalate", FIRST), ruling("proceed", SUNDAY), label(1, "false_alarm", SUNDAY),
    ruling("escalate"), ruling("escalate", SECOND, { step: "risk_judge.recorded" }), ruling("proceed"),
    ruling("escalate", SECOND, { availability: "unavailable" }),
    label(2, "false_alarm"), label(3, "confirmed"), label(4, "confirmed"), label(5, "unproven"), label(6, "other"),
    label(7, "confirmed", "no time"),
    // The judge's ruling on a plan record that a machine filed is about no change.
    ruling("escalate", SECOND, { head_sha: undefined, task_id: "W1-T1", evidence_tier: "filing", family: "retro" }),
  ], options).riskStops;
  assert.deepEqual(report.weeks, [
    { week: "2026-12-14", rulings: 2, stops: 1, labelled: { false_alarm: 1, confirmed: 0, unproven: 0 }, falseAlarmShare: 1,
      bySource: { main_check: { false_alarm: 1, confirmed: 0, unproven: 0 } } },
    { week: "2026-12-21", rulings: 3, stops: 2, labelled: { false_alarm: 1, confirmed: 2, unproven: 1 }, falseAlarmShare: 1 / 3,
      bySource: { main_check: { false_alarm: 1, confirmed: 2, unproven: 1 } } },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /acme/);
  // No clear label is no share, never a zero.
  assert.equal(deriveJudgeCalibration([label(5, "unproven")], options).riskStops.weeks[0]?.falseAlarmShare, null);
});

test("W1-T19187 criterion 2: a stop that two parties labelled counts once and shows whether main agreed with the second model", () => {
  const rows = [
    label(1, "false_alarm", FIRST, "second_opinion"), label(1, "confirmed"),
    label(2, "false_alarm", FIRST, "second_opinion"), label(2, "false_alarm"),
    label(3, "false_alarm", FIRST, "second_opinion"), label(3, "unproven"),
    label(4, "confirmed", FIRST, "second_opinion"), label(4, "false_alarm", SECOND, "second_opinion"),
    { ...label(5, "confirmed"), decided_by: undefined },
  ];
  for (const order of [rows, [...rows].reverse()]) {
    const fold = emptyRiskStopFold();
    for (const row of order) foldRiskStopRow(fold, row);
    const { weeks, secondOpinionChecked } = riskStopReport(fold);
    assert.deepEqual(secondOpinionChecked, { checked: 2, overturned: 1 });
    assert.deepEqual(weeks.map((w) => [w.week, w.labelled, w.bySource]), [
      ["2026-12-14", { false_alarm: 1, confirmed: 0, unproven: 0 }, { second_opinion: { false_alarm: 1, confirmed: 0, unproven: 0 } }],
      ["2026-12-21", { false_alarm: 2, confirmed: 2, unproven: 0 }, {
        main_check: { false_alarm: 1, confirmed: 1, unproven: 0 }, second_opinion: { false_alarm: 1, confirmed: 0, unproven: 0 },
        unnamed: { false_alarm: 0, confirmed: 1, unproven: 0 },
      }],
    ].map(([week, labelled, bySource]) => [week, labelled, bySource]));
  }
});

test("W1-T19187 criterion 3: a second opinion that lifts a stop is no ruling of the judge", () => {
  const lift = ruling("proceed", SECOND, { decided_by: "second_opinion" });
  const report = deriveJudgeCalibration([ruling("escalate"), lift], options);
  assert.deepEqual([report.riskStops.weeks[0]?.rulings, report.riskStops.weeks[0]?.stops], [1, 1]);
  assert.equal(report.judges[0]?.verdicts, 1);
  assert.equal(report.judges[0]?.rawPassRate, 0);
  assert.equal(report.excluded["second-opinion-lift"], 1);
  // The analytics reader passes on every field that this needs.
  assert.equal(judgeCalibrationRow(lift)?.decided_by, "second_opinion");
  assert.deepEqual(judgeCalibrationRow({ ...label(1, "confirmed"), findings: ["text"] }), label(1, "confirmed"));
});

test("W1-T19187 criterion 4: the count survives a checkpoint, and one without it starts from nothing", () => {
  const fold = emptyJudgeVerdictFold();
  for (const row of [ruling("escalate"), label(1, "confirmed")]) foldJudgeVerdictRow(fold, row);
  const stored = JSON.parse(JSON.stringify(judgeVerdictFoldToJson(fold))) as Record<string, unknown>;
  const read = judgeVerdictFoldFromJson(stored);
  assert.deepEqual(read.riskStops, fold.riskStops);
  assert.deepEqual(finishJudgeCalibration(read, options).riskStops.weeks.map((w) => w.labelled.confirmed), [1]);
  delete stored.riskStops;
  assert.deepEqual(judgeVerdictFoldFromJson(stored).riskStops, emptyRiskStopFold());
});

test("W1-T19187 criterion 5: the weekly part of the daily summary has one line about the safety judge", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-risk-week-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const ts = new Date().toISOString();
  const rows = [{ step: "run.start", ts, run_id: "R-1", task_class: "implement" }, { ...ruling("escalate", ts), run_id: "R-2" }, label(1, "false_alarm", ts)];
  // A replayed copy of a row counts once.
  writeFileSync(ledgerPath, [...rows, rows[1]].map((row) => JSON.stringify(row) + "\n").join(""));
  const { text } = runDigestCadenceReport({ ledgerPath, sinceIso: ts, deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" } });
  assert.match(text, /safety judge, week since \S+: 1 of 1 rulings stopped a change; 1 of 1 labelled stops were false alarms \(100%\)$/m);

  assert.equal(riskStopWeekLine([], FIRST), undefined);
  assert.equal(riskStopWeekLine([ruling("proceed")], FIRST), `safety judge, week since ${FIRST}: 0 of 1 rulings stopped a change; no stop has a clear label yet`);
  assert.equal(riskStopWeekLine([
    label(1, "false_alarm", FIRST, "second_opinion"), label(1, "confirmed"), label(2, "false_alarm"), label(3, "unproven"),
  ], FIRST), `safety judge, week since ${FIRST}: 0 of 0 rulings stopped a change; 1 of 2 labelled stops were false alarms (50%), 1 more could not be settled; main disagreed with the second model on 1 of 1`);
});

test("W1-T19187 criterion 6: invariant:the-older-judge-numbers-are-unchanged", () => {
  const before = [ruling("escalate", SECOND, { run_id: "R-1" }), ruling("proceed", SECOND, { run_id: "R-2" })];
  const older = (rows: Array<Record<string, unknown>>) => ({ ...deriveJudgeCalibration(rows, options), riskStops: undefined });
  assert.equal(older(before).judges[0]?.verdicts, 2);
  assert.deepEqual(older([...before, label(1, "confirmed"), ruling("escalate", SECOND, { step: "risk_judge.recorded" })]), older(before));
});
