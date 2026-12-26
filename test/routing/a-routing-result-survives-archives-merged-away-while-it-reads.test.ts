import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { experimentArmForTask, ROUTING_EXPERIMENTS, type RoutingExperiment } from "#src/lib/routing-experiments.js";
import { evaluateRoutingExperimentResult, recordRoutingExperimentResults } from "#src/lib/routing-experiment-result.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// OBSERVED on core 2026-12-25: a measurement cadence run that started about 03:28Z failed at 03:48Z with "routing result ledger
// unreadable" and named three archives that a compaction at 03:33Z had merged into one. No model trial result was written that day.

type Row = Record<string, unknown>;
const today = "2026-11-13";
const experiment: RoutingExperiment = { ...ROUTING_EXPERIMENTS[0]!, id: "merged-away-fixture", startedOn: "2026-11-01", minTasksPerArm: 2,
  decision: { minimumDifference: 0.5, power: 0.8, confidence: 0.95, stopOn: "2026-11-30" } };
const NAMES = [1, 2, 3, 4, 5].map((hour) => `ledger.2026-11-13T0${hour}-00-00-000Z.ndjson.gz`);
const FIRST_MERGE = "ledger.2026-11-13T04-00-00-001Z.ndjson.gz";
const SECOND_MERGE = "ledger.2026-11-13T05-00-00-001Z.ndjson.gz";

const tasks = Object.values(experiment.arms).flatMap((arm) => Array.from({ length: 1000 }, (_, i) => `W1-T${i + 1}`)
  .filter((task) => experimentArmForTask(experiment, task).arm === arm).slice(0, 3));
/** Six builds, one of them without a pull request: counting a row twice or losing one changes the result. */
const ROWS: Row[] = tasks.flatMap((task, index) => [
  { ts: `${today}T00:0${index}:00.000Z`, task_id: task, step: "worker.assignment", worker_assignment: { id: task,
    selected: { provider: "codex" }, routing: { decision: { ab: experiment.id } } } },
  { ts: `${today}T00:1${index}:00.000Z`, task_id: task, selection_assignment_id: task, step: "verdict",
    verdict: index === 4 ? "no_pr" : "merged", total_cost_usd: index + 1, worker_duration_ms: 60_000 }]);

function corpus(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}result-merged-archive-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const text = (rows: Row[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  NAMES.forEach((name, index) => writeFileSync(join(stateDir, name), gzipSync(text(ROWS.slice(index * 2, index * 2 + 2)))));
  writeFileSync(join(stateDir, "ledger.ndjson"), text(ROWS.slice(NAMES.length * 2)));
  /** What compaction leaves: one archive with every row of `names`, and the originals moved to its store. */
  const compact = (names: readonly string[], into: string): void => {
    writeFileSync(join(stateDir, into), gzipSync(names.map((name) => gunzipSync(readFileSync(join(stateDir, name))).toString()).join("")));
    mkdirSync(join(stateDir, "ledger-superseded"), { recursive: true });
    for (const name of names) renameSync(join(stateDir, name), join(stateDir, "ledger-superseded", name));
  };
  return { stateDir, compact };
}

/** Runs `during[name]` once, as the read opens the archive `name`, and returns the archives opened, in order. */
function whileReading(t: TestContext, during: Record<string, () => void>): string[] {
  const opened: string[] = [];
  const open = fs.createReadStream;
  const saw = (path: unknown): void => {
    const name = basename(String(path));
    if (!name.endsWith(".gz")) return;
    opened.push(name);
    const act = during[name];
    delete during[name];
    act?.();
  };
  t.mock.method(fs, "createReadStream", ((path: string, options?: Parameters<typeof open>[1]) => {
    // The descriptor is taken first, so a file this read has already reached stays readable, as it does on a real host.
    let fd: number;
    try {
      fd = fs.openSync(path, "r");
    } catch {
      return open(path, options);
    }
    saw(path);
    return open(path, { ...(typeof options === "object" ? options : {}), fd });
  }) as typeof open);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return opened;
}

const recordedRows = (stateDir: string): Row[] => readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n")
  .map((line) => JSON.parse(line) as Row).filter((row) => row.step === "routing.experiment.result");

test("a routing result is recorded when archives are merged away twice during its read", async (t) => {
  const expected = evaluateRoutingExperimentResult(ROWS, experiment, today);
  assert.deepEqual(expected.arms.map((arm) => arm.pipelines.build.assignments), [3, 3], "fixture: every row counts");
  const { stateDir, compact } = corpus(t);
  // The first merge takes an archive this read has already opened with two it has not. The second takes the merged file itself.
  const opened = whileReading(t, { [NAMES[1]!]: () => compact(NAMES.slice(1, 4), FIRST_MERGE),
    [FIRST_MERGE]: () => compact([FIRST_MERGE, NAMES[4]!], SECOND_MERGE) });

  const results = await recordRoutingExperimentResults({ stateDir, today, experiments: [experiment] });

  assert.deepEqual(readdirSync(stateDir).filter((name) => name.endsWith(".gz")), [NAMES[0], SECOND_MERGE], "fixture: both merges ran");
  assert.deepEqual(results, [expected], "no row is lost and none is counted twice");
  assert.deepEqual(recordedRows(stateDir).map((row) => row.result), [JSON.parse(JSON.stringify(expected))]);
  assert.deepEqual(opened.filter((name) => name === NAMES[0]), [NAMES[0]], "an archive read whole is not opened again");
});

test("an archive that cannot be read still stops the routing result, also when others were merged away", async (t) => {
  const { stateDir, compact } = corpus(t);
  const broken = join(stateDir, NAMES[0]!);
  writeFileSync(broken, "not a gzip file");
  whileReading(t, { [NAMES[1]!]: () => compact(NAMES.slice(2, 4), FIRST_MERGE) });

  await assert.rejects(recordRoutingExperimentResults({ stateDir, today, experiments: [experiment] }),
    { message: `routing result ledger unreadable: ${broken}` });

  assert.ok(readdirSync(stateDir).includes(FIRST_MERGE), "fixture: the merge ran during the read");
  assert.deepEqual(recordedRows(stateDir), [], "no result is written from part of the log");
});
