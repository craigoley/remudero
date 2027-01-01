import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateWeeklyBurnByModelClass,
  buildGather,
  gatherRuns,
  modelClassWeeklyBurnTable,
  parseLedger,
  renderGather,
  runModelAttribution,
} from "#src/lib/retro.js";
import { validateMounts, type Mounts } from "#src/lib/mounts.js";

// P34(d) and P105: weekly turn burn follows the run's recorded model.
function fixtureMounts(docsModel: "haiku" | "sonnet" = "haiku"): Mounts {
  return validateMounts({
    tiers: { haiku: 1, sonnet: 2, opus: 3 },
    efforts: { low: 1, medium: 2, high: 3 },
    architect: { model: "opus", effort: "high", max_turns: 400, context_budget: 180000 },
    judge: { model: "opus", effort: "high", max_turns: 400, context_budget: 150000 },
    synthesis: {
      retro: { model: "opus", effort: "high", max_turns: 400, context_budget: 180000 },
      triage: { model: "opus", effort: "low", max_turns: 400, context_budget: 180000 },
      inbox_draft: { model: "opus", effort: "high", max_turns: 400, context_budget: 180000 },
    },
    routes: {
      implement: {
        low: {
          src: { model: "sonnet", effort: "medium", max_turns: 400, context_budget: 120000 },
          docs: { model: docsModel, effort: "low", max_turns: 400, context_budget: 60000 },
        },
      },
    },
  });
}

// The current UTC ISO week is Monday 2026-01-05T00:00:00.000Z through the
// following Monday (2026-01-12T00:00:00.000Z) — `now` sits inside it (Tuesday).
const NOW = Date.parse("2026-01-06T10:00:00.000Z");

// A records a GPT model despite the haiku route. B records sonnet at implement.done.
// C starts in the prior week and finishes in this one. D has no model evidence.
// E carries the haiku route on run.start only.
const LEDGER = [
  `{"ts":"2026-01-05T01:00:00.000Z","run_id":"A","task_id":"TA","step":"run.start","type":"implement","risk":"low","task_class":"docs","mount":{"model":"haiku"}}`,
  `{"ts":"2026-01-05T01:01:00.000Z","run_id":"A","task_id":"TA","step":"implement.done","num_turns":4,"cost_usd":0.1}`,
  `{"ts":"2026-01-05T01:02:00.000Z","run_id":"A","task_id":"TA","step":"verdict","verdict":"merged","cost_usd":0.1,"model":"gpt-6.2-sol"}`,
  `{"ts":"2026-01-06T02:00:00.000Z","run_id":"B","task_id":"TB","step":"run.start","type":"implement","risk":"low","task_class":"src"}`,
  `{"ts":"2026-01-06T02:01:00.000Z","run_id":"B","task_id":"TB","step":"implement.done","num_turns":20,"cost_usd":3.0,"model":"sonnet"}`,
  `{"ts":"2026-01-06T02:02:00.000Z","run_id":"B","task_id":"TB","step":"verdict","verdict":"merged","cost_usd":3.0}`,
  `{"ts":"2026-01-04T23:59:59.999Z","run_id":"C","task_id":"TC","step":"run.start","type":"implement","risk":"low","task_class":"docs"}`,
  `{"ts":"2026-01-05T00:01:00.000Z","run_id":"C","task_id":"TC","step":"implement.done","num_turns":999,"cost_usd":999}`,
  `{"ts":"2026-01-05T00:02:00.000Z","run_id":"C","task_id":"TC","step":"verdict","verdict":"merged","cost_usd":999,"model":"opus"}`,
  `{"ts":"2026-01-07T03:00:00.000Z","run_id":"D","task_id":"TD","step":"run.start","type":"implement","risk":"low","task_class":"docs"}`,
  `{"ts":"2026-01-07T03:01:00.000Z","run_id":"D","task_id":"TD","step":"implement.done","num_turns":5,"cost_usd":1.0}`,
  `{"ts":"2026-01-07T03:02:00.000Z","run_id":"D","task_id":"TD","step":"verdict","verdict":"merged","cost_usd":1.0}`,
  `{"ts":"2026-01-08T04:00:00.000Z","run_id":"E","task_id":"TE","step":"run.start","type":"implement","risk":"low","task_class":"docs","mount":{"model":"haiku"}}`,
  `{"ts":"2026-01-08T04:01:00.000Z","run_id":"E","task_id":"TE","step":"implement.done","num_turns":1}`,
  `{"ts":"2026-01-08T04:02:00.000Z","run_id":"E","task_id":"TE","step":"verdict","verdict":"merged"}`,
].join("\n");

function gatherWeeklyBurn(mounts = fixtureMounts()) {
  const gather = buildGather({ ledgerNdjson: LEDGER, learningsMd: "# L\n", mounts, now: NOW });
  assert.ok(gather.weeklyBurnByModelClass);
  return gather.weeklyBurnByModelClass;
}

test("W1-T20505 criterion 1: a run is grouped by its recorded model despite a different mount route", () => {
  const rows = gatherWeeklyBurn();
  const recorded = rows.find((row) => row.model === "gpt-6.2-sol");
  assert.ok(recorded);
  assert.equal(recorded.runs, 1);
  assert.equal(recorded.turnsThisWeek, 4);
});

test("W1-T20505 criterion 2: runs without recorded model evidence are unattributed despite route evidence", () => {
  const rows = gatherWeeklyBurn();
  const unattributed = rows.find((row) => row.model === "unattributed");
  assert.ok(unattributed);
  assert.equal(unattributed.runs, 2);
  assert.equal(unattributed.turnsThisWeek, 6);
  assert.ok(rows.every((row) => row.model !== "haiku"));
});

test("W1-T20505 criterion 3: changing a routing row alone moves no run's burn", () => {
  assert.deepEqual(gatherWeeklyBurn(fixtureMounts("sonnet")), gatherWeeklyBurn());
});

test("invariant:week-window-honored — a run whose start falls outside its UTC week counts in no burn row and no total.", () => {
  const rows = gatherWeeklyBurn();
  assert.ok(rows.every((row) => row.model !== "opus"));
  assert.equal(rows.reduce((sum, row) => sum + row.runs, 0), 4);
  assert.equal(rows.reduce((sum, row) => sum + row.turnsThisWeek, 0), 30);
  assert.equal(rows.reduce((sum, row) => sum + row.costUsdThisWeek, 0), 4.1);
});

test("W1-T20620 criterion 1: weekly burn shares use three-decimal precision", () => {
  assert.deepEqual(gatherWeeklyBurn().map((row) => row.shareOfWeeklyBurn), [0.133, 0.667, 0.2]);
});

test("W1-T20620 criterion 2: burn shares use turns rather than dollars", () => {
  const rows = gatherWeeklyBurn();
  assert.deepEqual(rows.map(({ model, costUsdThisWeek, shareOfWeeklyBurn }) => [model, costUsdThisWeek, shareOfWeeklyBurn]), [
    ["gpt-6.2-sol", 0.1, 0.133],
    ["sonnet", 3, 0.667],
    ["unattributed", 1, 0.2],
  ]);
});

test("W1-T20620 criterion 3: rounded shares partition the week within their rounding error", () => {
  const records = parseLedger(LEDGER);
  const runs = gatherRuns(records).filter((run) => ["A", "B", "D"].includes(run.runId));
  for (const { turns, shares } of [
    { turns: [1, 1, 1], shares: [0.333, 0.333, 0.333] },
    { turns: [1, 1, 4], shares: [0.167, 0.167, 0.667] },
    { turns: [1, 2, 4], shares: [0.143, 0.286, 0.571] },
  ]) {
    const mixedRuns = runs.map((run, index) => ({ ...run, numTurns: turns[index] }));
    const rows = aggregateWeeklyBurnByModelClass(mixedRuns, runModelAttribution(records), NOW);
    assert.deepEqual(rows.map((row) => row.shareOfWeeklyBurn), shares);
    const sum = rows.reduce((total, row) => total + row.shareOfWeeklyBurn, 0);
    assert.ok(Math.abs(sum - 1) <= rows.length * (0.0005 + Number.EPSILON));
  }
});

test("invariant:empty-week-reads-zero — a week with no runs returns an empty list and never divides by zero.", () => {
  const records = parseLedger(LEDGER);
  const distantNow = Date.parse("2030-06-01T00:00:00.000Z");
  assert.deepEqual(aggregateWeeklyBurnByModelClass(gatherRuns(records), runModelAttribution(records), distantNow), []);
});

test("modelClassWeeklyBurnTable renders a markdown row per model, with the share as a percentage", () => {
  const table = modelClassWeeklyBurnTable(gatherWeeklyBurn());
  assert.match(table, /model \| runs \| turns this week \| share of weekly burn/);
  assert.match(table, /\| gpt-6\.2-sol \| 1 \| 4 \| 13\.3%/);
  assert.match(table, /\| sonnet \| 1 \| 20 \| 66\.7%/);
  assert.match(table, /\| unattributed \| 2 \| 6 \| 20\.0%/);
});

test("invariant:mounts-gates-the-section — buildGather omits the burn section without a mounts table and keeps its heading with one.", () => {
  const withoutMounts = buildGather({ ledgerNdjson: LEDGER, learningsMd: "# L\n", now: NOW });
  assert.equal(withoutMounts.weeklyBurnByModelClass, undefined);
  assert.doesNotMatch(renderGather(withoutMounts), /Weekly burn BY MODEL CLASS/);

  const withMounts = buildGather({ ledgerNdjson: LEDGER, learningsMd: "# L\n", mounts: fixtureMounts(), now: NOW });
  const rendered = renderGather(withMounts);
  assert.match(rendered, /Weekly burn BY MODEL CLASS \(P34 clause \(d\), W1-T250\)/);
  assert.match(rendered, /\| gpt-6\.2-sol \| 1 \| 4 \| 13\.3%/);
});
