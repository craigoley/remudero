// The reader-agreement check parsed every ledger row it had kept in one go. On a week of a busy plan's rows that held the daemon's
// loop for seconds. This test hands the check its rows at once, so the only turns that differ between two checks are the parse's own.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { checkReaderAgreement } from "#src/lib/reader-agreement.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("the daemon gets the loop back while a reader check parses the rows it kept", async (t) => {
  const { dir } = ownedFixtureDir(t, "reader-check-turns");
  const state = join(dir, "state");
  mkdirSync(state);
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, JSON.stringify({ ts: "2026-10-10T08:59:00.000Z", task_id: "DAEMON", run_id: "d", step: "daemon.alive" }) + "\n");
  writeFileSync(join(state, "status.json"), JSON.stringify({ tasks: {} }));
  const corpus = await readLedgerUnionRawLinesAsync(state, { refuseIncomplete: true });
  const plan = loadPlanFromYaml("- id: W1-T1\n  title: one\n  repo: r\n  type: implement\n  depends_on: []\n  status: queued\n", "fixture");
  const github = { ...buildBatchedGithub("o", `reader-check-turns-${process.pid}`, {
    fetchAll: () => [], fetchAllIssues: () => [], commitTrailerIndex: () => new Map(), ttlMs: 3_600_000,
  }), changedFiles: () => undefined };
  const padding = "x".repeat(1_000);

  /** How often another callback ran while a check read `rows` rows. */
  const turnsOver = async (rows: number): Promise<number> => {
    const rawLines = Array.from({ length: rows }, (_, i) =>
      JSON.stringify({ ts: "2026-10-10T08:01:00.000Z", task_id: "W1-T9", step: "run.start", run_id: `r${i}`, padding }));
    let turns = 0;
    let waiting = setImmediate(function again() { turns += 1; waiting = setImmediate(again); });
    try {
      const findings = await checkReaderAgreement({ ledgerPath, runId: "SWEEP-turns", owner: "o", repo: "r", plan, appendLine: () => {},
        queueGithub: () => github, independentCorpus: async () => ({ ...corpus, rawLines }),
        boardReader: () => ({ dispatchStreaks: {}, healthyDeploys: {}, queuedTaskCount: -1 }) });
      assert.equal(findings.find((finding) => finding.figure === "queued_task_count")?.independent_value, 1, "the count is made from the rows");
    } finally { clearImmediate(waiting); }
    return turns;
  };
  const few = await turnsOver(1);
  assert.ok(await turnsOver(4_000) >= few + 10, "4 MB of rows is parsed over many turns");
});
