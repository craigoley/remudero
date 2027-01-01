import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { askDecisionModel, DECISION_ANSWERED_STEP } from "#src/lib/decision-model.js";
import { periodOf, projectFlowRow } from "#src/lib/field-trials-flow.js";
import { judgeSettlementEvidence, judgeTrialCells, judgeTrialRows } from "#src/lib/field-trials-judges.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { productionRefreshJudge } from "#src/lib/refresh-value.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("decision answer role criterion 1: after a promotion within the week primary and shadow answers fall in separate cells", { timeout: 5000 }, async (t) => {
  const { dir } = ownedFixtureDir(t, "decision-answer-role");
  const model = "decisions-eastus";
  const originalMounts = mountsPath(REPO_ROOT);
  const candidate = loadMounts(originalMounts).decision_models![model]!;
  assert.equal(candidate.endpoint.source, "cash-entry");
  const mounts = parse(readFileSync(originalMounts, "utf8")) as Record<string, unknown>;
  const table = mountsPath(dir);
  mkdirSync(dirname(table));
  const config = { root: dir, dailyCapUsd: 25, workerProviders: {
    cashDeploymentEndpoints: { [candidate.endpoint.entry]: { endpoint: "https://decisions.invalid", keyEnv: "RMD_FIXTURE_DECISION_KEY" } },
  } } as Config;

  async function judge(prNumber: number, headSha: string, ts: string, overlap: number, fallback: boolean) {
    const rows: Record<string, unknown>[] = [];
    let recordComparison!: () => void;
    const shadowCompared = new Promise<void>((resolve) => { recordComparison = resolve; });
    const verdict = await productionRefreshJudge({
      repoRoot: dir, stateDir: join(dir, "state"), diff: async () => "diff",
      log: (step, fields) => {
        rows.push({ step, ts, ...fields });
        if (step === "judge_shadow.compared") recordComparison();
      },
      spawn: async () => {
        assert.ok(fallback, "the promoted model gives the ruling without a worker");
        return { text: '{"verdict":"overlap","reason":"the files intersect"}', subtype: "success", costUsd: 0.001,
          numTurns: 1, tokens: { input: 40, output: 10, cacheRead: 0, cacheCreation: 0 } } as WorkerResult;
      },
      shadowDecisions: {
        config: () => config, env: { RMD_FIXTURE_DECISION_KEY: "fixture" },
        learnedLimit: () => undefined, ownerRepo: async () => ({ owner: "example", repo: "project" }),
        ask: (cfg, request) => askDecisionModel(cfg, { ...request, clock: fixedClock(Date.parse(ts)),
          fetchImpl: async () => new Response(JSON.stringify({ model: candidate.deployment, usage: { input_tokens: 40, output_tokens: 0 },
            answers: [{ type: "choice", name: "refresh_value", choice: overlap > 0.5 ? "overlap" : "independent",
              probabilities: [{ value: "overlap", probability: overlap }, { value: "independent", probability: 1 - overlap }] }],
          })) }),
      },
    })({ prNumber, headSha, prFiles: ["a"], baseFiles: ["a"], baseTruncated: false, cause: "tests", ciInFlight: false });
    assert.equal(verdict, "overlap");
    if (overlap < 0.5) await shadowCompared;
    const receipt = readLedgerLines(join(dir, "state", "ledger.ndjson"))
      .find((row) => row.step === DECISION_ANSWERED_STEP && row.head_sha === headSha);
    assert.ok(receipt);
    return [...rows, { ...receipt, ts }];
  }

  writeFileSync(table, stringify({ ...mounts, judge_shadows: { "refresh-value": model } }));
  const shadow = await judge(1, "abc1234", "2026-10-05T12:00:00Z", 0.1, true);
  writeFileSync(table, stringify({ ...mounts, judge_shadows: { "refresh-value": {
    primary: model, threshold: { model: candidate.deployment, surface: "decisions", value: 0.8 },
  } } }));
  const primary = await judge(2, "abc2345", "2026-10-06T12:00:00Z", 0.9, false);
  const skipped = await judge(3, "abc3456", "2026-10-07T12:00:00Z", 0.6, true);
  const reviews = [1, 2, 3].flatMap((pr_number) => [
    { step: "review.posted", pr_number, ts: "2026-10-05T09:00:00Z", state: "success", head_sha: "aaaaaaa" },
    { step: "review.posted", pr_number, ts: "2026-10-08T09:00:00Z", state: "failure", head_sha: "bbbbbbb" },
  ]);
  const evidence = judgeSettlementEvidence("2026-10-09T00:00:00Z", [], reviews.map((row, i) => projectFlowRow(row, `review-${i}`)));
  const cellsOf = (rows: Record<string, unknown>[]) => judgeTrialCells(judgeTrialRows("core",
    rows.map((row, i) => projectFlowRow(row, `judge-${i}`)), evidence).rows, periodOf).filter((cell) => cell.model === model);
  const cells = cellsOf([...shadow, ...primary, ...skipped]);
  assert.deepEqual(cells.map((cell) => [cell.period, cell.side, cell.decisions, cell.abstained, cell.settled?.settled, cell.settled?.accuracy]), [
    ["2026-10-05", undefined, 1, 0, 1, 0],
    ["2026-10-05", "primary", 2, 1, 1, 1],
  ]);
  assert.deepEqual(cells[0]?.settled?.primary, { settled: 1, correct: 1, accuracy: 1 });
  assert.deepEqual([...shadow, ...primary, ...skipped].filter((row) => row.step === DECISION_ANSWERED_STEP)
    .map((row) => row.served_as_primary), [false, true, true]);

  const legacy = cellsOf([...shadow, ...primary, ...skipped].map(({ served_as_primary: _, ...row }) => row));
  assert.deepEqual(legacy.map((cell) => [cell.side, cell.decisions, cell.abstained, cell.settled?.accuracy]), [[undefined, 3, 1, 0.5]]);
});
