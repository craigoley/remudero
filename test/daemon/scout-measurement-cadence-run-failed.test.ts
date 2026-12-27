import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { runDaemon } from "#src/lib/daemon.js";
import type { MeasurementCadenceChildRunner, MeasurementCadenceRunResult } from "#src/lib/measurement-cadence.js";
import { loadPlan } from "#src/lib/plan.js";
import { recordRoutingExperimentResults } from "#src/lib/routing-experiment-result.js";
import { ROUTING_EXPERIMENTS, type RoutingExperiment } from "#src/lib/routing-experiments.js";
import { recordRoutingPolicyEstimates } from "#src/lib/routing-policy-estimate.js";
import { drainDetachedSweepActions } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// The scout's rows were mostly the cadence child ending with "routing result|policy ledger unreadable": compaction merged
// archives away while the pass read them. These drive the two passes that threw, through the daemon's own child logging.

const today = "2026-11-13";
const experiment: RoutingExperiment = { ...ROUTING_EXPERIMENTS[0]!, id: "scout-run-failed-fixture", startedOn: "2026-11-01" };
const NAMES = [1, 2, 3, 4, 5].map((hour) => `ledger.2026-11-13T0${hour}-00-00-000Z.ndjson.gz`);
const FIRST_MERGE = "ledger.2026-11-13T04-00-00-001Z.ndjson.gz";
const SECOND_MERGE = "ledger.2026-11-13T05-00-00-001Z.ndjson.gz";

function corpus(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scout-run-failed-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const line = (n: number): string => `${JSON.stringify({ ts: `${today}T00:0${n}:00.000Z`, run_id: `r${n}`, step: "pr.opened" })}\n`;
  NAMES.forEach((name, index) => writeFileSync(join(stateDir, name), gzipSync(line(index))));
  writeFileSync(join(stateDir, "ledger.ndjson"), line(9));
  /** What compaction leaves: one archive with every row of `names`, and the originals moved to its store. */
  const compact = (names: readonly string[], into: string): void => {
    writeFileSync(join(stateDir, into), gzipSync(names.map((name) => gunzipSync(readFileSync(join(stateDir, name))).toString()).join("")));
    mkdirSync(join(stateDir, "ledger-superseded"), { recursive: true });
    for (const name of names) renameSync(join(stateDir, name), join(stateDir, "ledger-superseded", name));
  };
  return { stateDir, compact };
}

/** Runs `during[name]` once, as a read opens the archive `name`. The caller may arm more while the reads go on. */
function whileReading(t: TestContext, during: Record<string, () => void>): void {
  const open = fs.createReadStream;
  t.mock.method(fs, "createReadStream", ((path: string, options?: Parameters<typeof open>[1]) => {
    const name = basename(String(path));
    const act = during[name];
    if (!act) return open(path, options);
    delete during[name];
    // The descriptor is taken first, so the archive this read has reached stays readable, as it does on a real host.
    const fd = fs.openSync(path, "r");
    act();
    return open(path, { ...(typeof options === "object" ? options : {}), fd });
  }) as typeof open);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

/** One daemon iteration whose cadence child settles with `passes`; returns the rows the daemon logged. */
async function daemonRows(stateDir: string, passes: () => Promise<void>) {
  const planPath = join(stateDir, "tasks.yaml");
  writeFileSync(planPath, "- id: T1\n  title: t\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const child: MeasurementCadenceChildRunner = {
    pending: () => false,
    start: () => ({ kind: "started", runId: "MEASUREMENT-CADENCE-CHILD-1", pid: 1, attempt: 1,
      settled: passes().then(() => ({}) as MeasurementCadenceRunResult) }),
  };
  let stopChecks = 0;
  // The one task is already merged, so nothing dispatches; the second stop check ends the loop after one iteration.
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async () => { throw new Error("no task is runnable"); },
    checkStop: () => (++stopChecks > 1 ? "one iteration" : undefined),
    sleep: async () => {},
    log: (step, extra) => rows.push({ step, extra }),
    checkMeasurementCadence: () => ({ fire: true, reason: "due" }),
    measurementCadenceChild: child,
  });
  await drainDetachedSweepActions();
  return rows;
}

// The scenario: compaction merges archives away, twice, while a cadence run is reading them.
test("W1-T18732: measurement_cadence.run_failed no longer recurs", async (t) => {
  const { stateDir, compact } = corpus(t);
  const during: Record<string, () => void> = { [NAMES[1]!]: () => compact(NAMES.slice(1, 4), FIRST_MERGE) };
  whileReading(t, during);

  const rows = await daemonRows(stateDir, async () => {
    await recordRoutingExperimentResults({ stateDir, today, experiments: [experiment] });
    // Compaction comes round again while the next pass is reading. Without the lines the first pass kept, it opens the archives (W1-T19333).
    rmSync(join(stateDir, "cache"), { recursive: true });
    during[FIRST_MERGE] = () => compact([FIRST_MERGE, NAMES[4]!], SECOND_MERGE);
    await recordRoutingPolicyEstimates({ stateDir, today });
  });

  assert.deepEqual(readdirSync(stateDir).filter((name) => name.endsWith(".gz")), [NAMES[0], SECOND_MERGE], "fixture: both merges ran");
  assert.deepEqual(rows.filter((row) => row.step === "measurement_cadence.run_failed"), []);
  assert.equal(rows.filter((row) => row.step === "measurement_cadence.ran").length, 1, "the run reached its completion row");
});

test("W1-T18732: the symptom is still recorded when its failure occurs", async (t) => {
  const { stateDir } = corpus(t);
  const broken = join(stateDir, NAMES[0]!);
  writeFileSync(broken, "not a gzip file");

  const rows = await daemonRows(stateDir, async () => {
    await recordRoutingExperimentResults({ stateDir, today, experiments: [experiment] });
  });

  assert.deepEqual(rows.filter((row) => row.step === "measurement_cadence.run_failed").map((row) => row.extra),
    [{ error: `routing result ledger unreadable: ${broken}`, run_id: "MEASUREMENT-CADENCE-CHILD-1" }]);
  assert.ok(!rows.some((row) => row.step === "measurement_cadence.ran"));
});
