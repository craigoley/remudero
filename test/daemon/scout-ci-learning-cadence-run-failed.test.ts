import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { runDaemon } from "#src/lib/daemon.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { ciLearningHandFixInput, mintCiLearningShards } from "#src/lib/measurement-cadence.js";
import { loadPlan } from "#src/lib/plan.js";
import { drainDetachedSweepActions } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// The scout's rows were all the rung's hand-fix evidence read ending "operator.intervention ledger is incomplete":
// compaction moved archives away during the read, or the read met a row still being appended. Both are driven here
// through the production evidence reader, under the daemon's own handling of a failed rung.

const NOW = "2026-11-16T12:00:00.000Z";
const NAMES = [1, 2, 3].map((hour) => `ledger.2026-11-15T0${hour}-00-00-000Z.ndjson.gz`);
const MERGED = "ledger.2026-11-15T03-00-00-001Z.ndjson.gz";

const intervention = (pr: number): string => `${JSON.stringify({
  ts: "2026-11-15T00:00:00.000Z", run_id: `INTERVENTION-${pr}`, task_id: "INCIDENT", step: "operator.intervention",
  at: "2026-11-14T00:00:00.000Z", surface: "pr", action: "push", target: `pr#${pr}`, intervention_actor: "operator_craig",
  cause_class: "ci-gate:owner:lint-failed", source: "test", evidence: { commit: `c${pr}`, files: ["src/lib/a.ts"], files_total: 1 },
})}\n`;

function corpus(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scout-ci-learning-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  return { root, stateDir, live: join(stateDir, LEDGER_FILENAME) };
}

/** Runs `act` once, as a read opens the archive `name`. */
function whileReading(t: TestContext, name: string, act: () => void): void {
  const open = fs.createReadStream;
  let armed = true;
  const mocked = t.mock.method(fs, "createReadStream", ((path: string, options?: Parameters<typeof open>[1]) => {
    if (!armed || basename(String(path)) !== name) return open(path, options);
    armed = false;
    // The descriptor is taken first, so the archive this read has reached stays readable, as it does on a real host.
    const fd = fs.openSync(path, "r");
    act();
    return open(path, { ...(typeof options === "object" ? options : {}), fd });
  }) as typeof open);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

/** One daemon iteration whose rung reads its evidence with the production reader; returns the rung's terminal rows.
 *  `onFailedRead` runs after a read fails, before the daemon sees the failure. */
async function daemonRows(root: string, onFailedRead: () => void = () => {}) {
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "- id: T1\n  title: t\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let stopChecks = 0;
  let reads = 0;
  const rung = async () => {
    reads += 1;
    const handFix = await ciLearningHandFixInput(root, root, new Date(NOW)).catch((e: unknown) => {
      onFailedRead();
      throw e;
    });
    const minted = mintCiLearningShards({ status: "populated", prsScanned: 0, unreadableShas: [], fullyObservedGatePrs: [], pairs: [] }, [], handFix);
    return {
      status: minted.status, draftCount: minted.drafts.length, excludedCount: 0, unreadableCount: 0,
      lessonRecurrences: { status: "unreadable" as const }, filedCount: 0, skippedCount: 0, refusedCount: 0,
    };
  };
  // The one task is already merged, so nothing dispatches; the second stop check ends the loop after one iteration.
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async () => { throw new Error("no task is runnable"); },
    checkStop: () => (++stopChecks > 1 ? "one iteration" : undefined),
    sleep: async () => {},
    log: (step, extra) => rows.push({ step, extra }),
    checkCiLearningCadence: () => ({ fire: true, reason: "due" }),
    runCiLearningCadence: rung,
  });
  await drainDetachedSweepActions();
  return {
    reads,
    failed: rows.filter((row) => row.step === "ci_learning_cadence.run_failed").map((row) => String(row.extra?.error)),
    ran: rows.filter((row) => row.step === "ci_learning_cadence.ran").map((row) => row.extra),
  };
}

test("W1-T18736: ci_learning_cadence.run_failed no longer recurs", async (t) => {
  await t.test("compaction moves archives away while the rung reads them", async (t) => {
    const { root, stateDir, live } = corpus(t);
    // The repeated class sits only in the two archives that are merged away, so a skipped row would show as no draft.
    [intervention(1), intervention(2), intervention(3)].forEach((row, i) => writeFileSync(join(stateDir, NAMES[i]!), gzipSync(i ? row : "")));
    writeFileSync(live, "");
    whileReading(t, NAMES[0]!, () => {
      const merged = NAMES.slice(1).map((name) => gunzipSync(readFileSync(join(stateDir, name))).toString()).join("");
      writeFileSync(join(stateDir, MERGED), gzipSync(merged));
      for (const name of NAMES.slice(1)) rmSync(join(stateDir, name));
    });

    const rows = await daemonRows(root);

    assert.deepEqual(readdirSync(stateDir).filter((name) => name.endsWith(".gz")).sort(), [NAMES[0], MERGED], "fixture: the merge ran");
    assert.deepEqual(rows.failed, []);
    assert.deepEqual(rows.ran.map((row) => row?.drafts), [1], "the moved rows were read from the merged archive");
  });

  await t.test("a row is still being appended to the live ledger", async (t) => {
    const { root, live } = corpus(t);
    writeFileSync(live, `${intervention(1)}${intervention(2)}${intervention(3).slice(0, 40)}`);

    // The writer finishes its row once the first read has met half of it.
    const rows = await daemonRows(root, () => appendFileSync(live, intervention(3).slice(40)));

    assert.deepEqual(rows.failed, []);
    assert.deepEqual(rows.ran.map((row) => row?.drafts), [1]);
  });
});

test("W1-T18736: the symptom is still recorded when its failure occurs", async (t) => {
  await t.test("an archive that is still listed and cannot be read", async (t) => {
    const { root, stateDir } = corpus(t);
    const broken = join(stateDir, NAMES[0]!);
    writeFileSync(broken, "not a gzip file");

    const rows = await daemonRows(root);

    assert.equal(rows.reads, 2, "read once more, and no further");
    assert.deepEqual(rows.failed, [`operator.intervention ledger is incomplete: ${broken}`]);
    assert.deepEqual(rows.ran, []);
  });

  await t.test("a torn row that a later append closed off", async (t) => {
    const { root, live } = corpus(t);
    writeFileSync(live, `${intervention(1).slice(0, 40)}\n${intervention(2)}`);

    const rows = await daemonRows(root);

    assert.deepEqual(rows.failed, [`operator.intervention ledger is incomplete: malformed rows ${live}:1`]);
    assert.deepEqual(rows.ran, []);
  });
});
