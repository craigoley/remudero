/**
 * W1-T17240: a config canary's rollback refused the whole revert when one of its files had left the repository (a task
 * record moved to the ops catalog), so an expired canary failed every later pass and never settled. The canary here has
 * the shape of the live one, core #20846: ten task budgets cut to 4.50, nine of whose records then moved.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Clock } from "#src/lib/clock.js";
import { CONFIG_GARDEN_CLASSES, readConfigCanaries, tendConfigCanaries, writeConfigCanaries, type ConfigCanary } from "#src/lib/config-gardener.js";
import { gardenStatePath, readGardenState, type GardenCheckout, type GardenLandOpts } from "#src/lib/gardener.js";
import { parseAcceptanceBlock } from "#src/lib/review.js";
import { makeTempDir } from "#src/lib/tmp.js";

const OPENED = "2026-11-25T06:18:12.959Z", EXPIRES = "2026-12-16T06:18:12.959Z";
const PR = "https://github.com/acme/remudero/pull/20846";
const HOUR = 3600 * 1000;
const BASELINES = ["12", "12", "60.00", "20.00", "30.00", "30.00", "30.00", "6.00", "6.00", "6.00"];
const IDS = BASELINES.map((_, i) => `W1-T${9900 + i}`);
const shardOf = (id: string): string => `plan/tasks.d/${id}-a-task.yaml`;
/** The record still in the repository; the other nine have moved. */
const HERE = IDS[2]!;
const record = (id: string, budget: string): string =>
  `- id: ${id}\n  title: "task ${id}"\n  repo: remudero\n  type: implement\n  budget_usd: ${budget}\n  status: queued\n`;

const canary = (): ConfigCanary => ({
  promotion: {
    version: "experiment-promotion-v1", promotionId: "config-budget:src-1795587492959", candidate: "budget_usd 4.50 for 10 queued src shard(s)",
    baseline: "declared budget_usd on those shards", scope: { repo: "remudero", policyScope: "budget:src" },
    comparisonPopulation: "implement tasks of class src", denominatorFloor: 5, observationWindow: { start: OPENED, end: EXPIRES },
    guardMetrics: [{ metricName: "merge_rate_drop", unit: "fraction", direction: "max", abortThreshold: 0.15 },
      { metricName: "cost_per_merged_ratio", unit: "ratio", direction: "max", abortThreshold: 1.25 }],
    maxExposure: 0.29, owner: "config gardener (W1-T4113)", expiresAt: EXPIRES,
    rollback: { plan: "revert the 10 edited line(s) in one PR", reason: "a cohort guardrail breach" }, createdAt: OPENED, state: "canary",
  },
  actionClass: "recalibrate-budget", prUrl: PR, cohort: { kind: "tasks", taskClass: "src", taskIds: IDS },
  edits: IDS.map((id, i) => ({ path: shardOf(id), from: `  budget_usd: ${BASELINES[i]}`, to: "  budget_usd: 4.50" })),
  shadowMetrics: [{ metricName: "shadow_overrun_rate", unit: "fraction", direction: "max", abortThreshold: 0.1 }],
  shadowObservations: [], exposedAt: "2026-11-25T08:30:35.240Z",
});

/** A checkout holding the records of `present` with the canary's budgets, its canary expired and holding the gardener. */
function expired(present: string[]) {
  const root = makeTempDir("config-rollback-gone");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "state"));
  for (const id of present) writeFileSync(join(root, shardOf(id)), record(id, "4.50"));
  const landed: GardenLandOpts[] = [], logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let now = Date.parse(EXPIRES) + HOUR;
  const clock: Clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const deps = {
    stateDir: join(root, "state"), repoRoot: root, clock,
    openWorkspace: (): GardenCheckout => ({
      root, dispose: () => {}, land: (opts) => `https://github.com/acme/remudero/pull/${30000 + landed.push(opts)}`,
    }),
    log: (step: string, extra?: Record<string, unknown>) => void logs.push({ step, extra }),
  };
  writeConfigCanaries(deps.stateDir, [canary()]);
  const statePath = gardenStatePath(deps.stateDir, "config");
  const state = readGardenState(statePath, CONFIG_GARDEN_CLASSES);
  writeFileSync(statePath, JSON.stringify({ ...state, pending: { prUrl: PR, actionClass: "recalibrate-budget", baseline: { trials: 0, successes: 0 } } }));
  return {
    root, landed, logs,
    tend: () => tendConfigCanaries(deps, async () => []),
    advance: (ms: number) => void (now += ms),
    stored: () => readConfigCanaries(deps.stateDir)[0]!,
    pending: () => readGardenState(statePath, CONFIG_GARDEN_CLASSES).pending,
    text: (id: string) => readFileSync(join(root, shardOf(id)), "utf8"),
  };
}
const moved = IDS.filter((id) => id !== HERE).map(shardOf).sort();

test("an expired canary reverts the files still here when one of its files has left the repository", async () => {
  const h = expired([HERE]);
  assert.equal(h.pending()?.prUrl, PR, "the open canary holds the gardener");
  const [result] = await h.tend();

  assert.equal(result?.step.verdict, "expired");
  assert.equal(h.landed.length, 1, "one revert");
  assert.deepEqual(h.landed[0]!.paths, [shardOf(HERE)], "of the one file still here");
  assert.equal(h.text(HERE), record(HERE, "60.00"), "its own baseline is back, not another record's");
  assert.equal(parseAcceptanceBlock(h.landed[0]!.body).length, 1, "one proof, for the one line put back");
  assert.equal(h.stored().promotion.state, "expired");
  assert.equal(h.stored().rollbackPrUrl, "https://github.com/acme/remudero/pull/30001");
  assert.equal(h.pending(), undefined, "the class is released");
});

test("a rollback names every file that left the repository in its row and its pull request body", async () => {
  const h = expired([HERE]);
  await h.tend();
  const rows = h.logs.filter((l) => l.step === "config.rollback_files_gone");
  assert.deepEqual(rows.map((r) => r.extra), [{ scope: "budget:src", pr_url: PR, files: moved }]);
  const said = h.landed[0]!.body.split("\n").find((line) => line.startsWith("Not reverted here"));
  for (const path of moved) assert.ok(said?.includes(`\`${path}\``), `${path} is named`);
  assert.equal(said?.includes(shardOf(HERE)), false, "the reverted file is not");

  const whole = expired(IDS);
  await whole.tend();
  assert.equal(whole.landed[0]!.paths.length, 10);
  assert.doesNotMatch(whole.landed[0]!.body, /Not reverted here/, "a complete revert says nothing of the kind");
  assert.equal(whole.logs.some((l) => l.step === "config.rollback_files_gone"), false);
});

test("a canary whose every file has left the repository settles without a pull request", async () => {
  const h = expired([]);
  const [result] = await h.tend();
  assert.equal(result?.step.verdict, "expired");
  assert.equal(h.landed.length, 0);
  assert.equal(h.stored().promotion.state, "expired");
  assert.equal(h.stored().rollbackPrUrl, undefined);
  assert.equal(h.pending(), undefined);
  assert.equal(h.logs.filter((l) => l.step === "config.rollback_files_gone").length, 1);

  h.advance(2 * HOUR);
  assert.deepEqual(await h.tend(), [], "a settled canary is not stepped again");
  assert.equal(h.logs.filter((l) => l.step === "config.rollback_files_gone").length, 1);
});

test("a changed line still refuses the whole revert when another file has left the repository", async () => {
  const h = expired([HERE, IDS[5]!]);
  writeFileSync(join(h.root, shardOf(IDS[5]!)), record(IDS[5]!, "8.00"));
  await assert.rejects(h.tend(), /rollback line changed or ambiguous/);
  assert.equal(h.text(HERE), record(HERE, "4.50"), "nothing is written");

  // A path that is there but cannot be read as a file is no absence either.
  rmSync(join(h.root, shardOf(IDS[5]!)));
  mkdirSync(join(h.root, shardOf(IDS[5]!)));
  h.advance(2 * HOUR);
  await assert.rejects(h.tend(), /EISDIR/);

  assert.equal(h.landed.length, 0);
  assert.equal(h.stored().promotion.state, "canary", "the canary stays open");
  assert.equal(h.pending()?.prUrl, PR);
});
