// OBSERVED on core 2026-12-27: the day's first measurement run spent 58 of its first 127 minutes in three steps that stream
// every ledger archive again each day: routing results 23 min, routing policy estimates 17 min, risk replay 18 min.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { gzipSync, zstdDecompressSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { growPrivateRiskReplayAtMeasurement } from "#src/lib/judge-calibration.js";
import { captureSettledRiskInput } from "#src/lib/judge-replay-settled-corpus.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { buildRiskJudgePrompt } from "#src/lib/risk-judge.js";
import { recordRoutingExperimentResults } from "#src/lib/routing-experiment-result.js";
import { experimentArmForTask, ROUTING_EXPERIMENTS, type RoutingExperiment } from "#src/lib/routing-experiments.js";
import { recordRoutingPolicyEstimates } from "#src/lib/routing-policy-estimate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ROUTING_DRAW_METHOD } from "#src/lib/worker-provider.js";

const DAY = "2026-11-13", NEXT = "2026-11-14";
const ARCHIVE = "ledger.2026-11-13T01-00-00-000Z.ndjson.gz", LATER = "ledger.2026-11-14T01-00-00-000Z.ndjson.gz";
const experiment: RoutingExperiment = { ...ROUTING_EXPERIMENTS[0]!, id: "kept-archive-fixture", startedOn: "2026-11-01" };
const tasks = Array.from({ length: 1000 }, (_, i) => `W1-T${i + 1}`).filter((id) => experimentArmForTask(experiment, id)).slice(0, 80);
const routed = (ids: string[], day: string) => ids.flatMap((id, n) => [
  { ts: `${day}T00:00:00.000Z`, run_id: `R-${id}`, task_id: id, step: "worker.assignment", worker_assignment: {
    id, requested: { effort: "high" }, selected: { provider: n % 2 ? "codex" : "claude" },
    routing: { decision: { ab: experiment.id, rule: "headroom-auction", capability: "implement" },
      propensity: { method: ROUTING_DRAW_METHOD, selectedProbability: 0.5, candidates: [{ provider: "claude", probability: 0.5 }, { provider: "codex", probability: 0.5 }] } } },
    benchmark_run: { work: { taskClass: { state: "observed", value: "fixture" } } } },
  { ts: `${day}T00:05:00.000Z`, step: "worker.activity", detail: "a row neither pass reads" },
  { ts: `${day}T00:10:00.000Z`, run_id: `R-${id}`, task_id: id, selection_assignment_id: id, step: "verdict", verdict: n % 3 ? "merged" : "failed",
    total_cost_usd: n, worker_duration_ms: 60_000 * n }]);
const OLD_ROWS = routed(tasks.slice(0, 60), DAY), NEW_ROWS = routed(tasks.slice(60), NEXT);

function corpus(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}kept-archive-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}
const addArchive = (stateDir: string, name: string, rows: readonly object[]): void => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, name), gzipSync(rows.map((row) => `${JSON.stringify(row)}\n`).join("")));
  utimesSync(join(stateDir, name), 1_800_000_000, 1_800_000_000); // whole seconds, so that a test can set the same time again
  writeFileSync(join(stateDir, "ledger.ndjson"), "", { flag: "a" });
};
/** Same size and times, no gzip: a pass that opens it refuses, so a pass that ends well did not open it. */
const makeUnreadable = (path: string): void => {
  const { size, mtime } = statSync(path);
  writeFileSync(path, "x".repeat(size));
  utimesSync(path, mtime, mtime);
};
const stored = (stateDir: string, holder: string) => join(stateDir, "cache", "rotation-digests", holder);
const both = async (stateDir: string, today: string) => ({
  results: await recordRoutingExperimentResults({ stateDir, today, experiments: [experiment] }),
  estimates: await recordRoutingPolicyEstimates({ stateDir, today }),
});

test("W1-T19333 criterion 1: a new day's routing passes open only the archives cut since the last day, with the results of a full read", async (t) => {
  const kept = corpus(t), full = corpus(t);
  addArchive(kept, ARCHIVE, OLD_ROWS);
  await recordRoutingExperimentResults({ stateDir: kept, today: DAY, experiments: [experiment] });
  makeUnreadable(join(kept, ARCHIVE));
  assert.ok((await recordRoutingPolicyEstimates({ stateDir: kept, today: DAY })).length > 0, "the estimates read the lines that the results pass kept");

  addArchive(kept, LATER, NEW_ROWS);
  addArchive(full, ARCHIVE, OLD_ROWS);
  addArchive(full, LATER, NEW_ROWS);
  const expected = await both(full, NEXT), answered = await both(kept, NEXT);
  assert.equal(expected.results[0]!.assignments, tasks.length, "positive control: the full read counts the tasks of both archives");
  assert.ok(expected.estimates.length > 0, "positive control: the full read has an estimate");
  assert.deepEqual(answered, expected);
});

/** Core's state with two judged pull requests, one row set in an archive. */
function judged(t: TestContext) {
  const root = corpus(t), config = { root } as Config, stateDir = dirname(ledgerPathFor(config)), repoRoot = join(root, "repo");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const prompt = buildRiskJudgePrompt({ change: { description: "Read the settings once" }, gatesState: {}, planContext: {} } as Parameters<typeof buildRiskJudgePrompt>[0]);
  const input_digest = captureSettledRiskInput({ stateDir, repoRoot }, prompt)!;
  const head = (n: number): string => n.toString(16).padStart(40, "0");
  const label = (n: number, value: string) => ({ step: "risk_judge.stop_checked", ts: `${DAY}T00:00:00.000Z`, pull_request: `acme/app#${n}`, pr_number: n,
    head_sha: head(n), label: value, decided_by: "main_check", judge_model: "check-model", input_digest });
  addArchive(stateDir, ARCHIVE, [label(1, "false_alarm"), label(2, "confirmed"), { step: "worker.activity", ts: `${DAY}T00:00:00.000Z`, detail: "a row the replay does not read" }]);
  const run = async (): Promise<Record<string, unknown>> => {
    await growPrivateRiskReplayAtMeasurement(config, fixedClock(Date.parse(`${NEXT}T12:00:00.000Z`)), repoRoot);
    const { status, cases, risk_cases } = readFileSync(ledgerPathFor(config), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.step === "judge_replay.corpus_grown").at(-1)!;
    return { status, cases, risk_cases };
  };
  return { stateDir, run };
}

test("W1-T19333 criterion 2: a second risk replay opens no archive it has read and counts the same cases", async (t) => {
  const { stateDir, run } = judged(t);
  const first = await run();
  assert.equal(first.status, "measured");
  assert.deepEqual([(first.risk_cases as Record<string, unknown>).confirmed, (first.risk_cases as Record<string, unknown>).false_alarm], [1, 1]);
  makeUnreadable(join(stateDir, ARCHIVE));
  assert.deepEqual(await run(), first);
});

test("W1-T19333 criterion 3: a damaged or outdated kept file has the archive read again", async (t) => {
  const full = corpus(t);
  addArchive(full, ARCHIVE, OLD_ROWS);
  const expected = await both(full, NEXT);
  const spoils: Record<string, (file: string, archive: string) => void> = {
    "one byte changed": (file) => { const bytes = readFileSync(file); bytes[bytes.length >> 1]! ^= 0xff; writeFileSync(file, bytes); },
    "cut short": (file) => writeFileSync(file, readFileSync(file).subarray(0, 100)),
    "emptied": (file) => writeFileSync(file, ""),
    "written for an earlier form of the archive": (_file, archive) => { const at = statSync(archive).mtimeMs / 1000 - 10; utimesSync(archive, at, at); },
  };
  for (const [name, spoil] of Object.entries(spoils)) {
    const kept = corpus(t);
    addArchive(kept, ARCHIVE, OLD_ROWS);
    await both(kept, DAY);
    spoil(join(stored(kept, "routing-results"), `${ARCHIVE}.lines.json`), join(kept, ARCHIVE));
    assert.deepEqual(await both(kept, NEXT), expected, name);

    spoil(join(stored(kept, "routing-results"), `${ARCHIVE}.lines.json`), join(kept, ARCHIVE));
    makeUnreadable(join(kept, ARCHIVE));
    await assert.rejects(both(kept, "2026-11-15"), /ledger unreadable/, `${name}: with the archive gone bad too, the pass refuses`);
  }
});

test("W1-T19333 criterion 4: a large kept file is packed, and each goes when its archive goes", async (t) => {
  const stateDir = corpus(t), directory = stored(stateDir, "routing-results");
  const many = Array.from({ length: 3 }, (_, i) => OLD_ROWS.map((row) => ({ ...row, copy: i }))).flat();
  addArchive(stateDir, ARCHIVE, many);
  addArchive(stateDir, LATER, NEW_ROWS);
  await both(stateDir, DAY);
  const packed = readFileSync(join(directory, `${ARCHIVE}.lines.json`));
  assert.equal(packed.subarray(0, 4).toString("hex"), "28b52ffd");
  const lines = many.filter((row) => row.step !== "worker.activity").map((row) => JSON.stringify(row));
  assert.deepEqual((JSON.parse(zstdDecompressSync(packed).toString("utf8")) as { lines: string[] }).lines, lines, "only the lines the passes read are kept");
  assert.ok(packed.length * 4 < lines.join("\n").length, `${lines.join("\n").length} characters became ${packed.length} bytes`);

  rmSync(join(stateDir, ARCHIVE));
  await both(stateDir, NEXT);
  assert.deepEqual(readdirSync(directory), [`${LATER}.lines.json`]);
});
