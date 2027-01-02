import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { orphanedAttemptFields } from "#src/lib/benchmark-run.js";
import { fixedClock } from "#src/lib/clock.js";
import { runEvidenceCoverageGardener } from "#src/lib/evidence-coverage-gardener.js";
import { whilePairedCopyLive } from "#src/lib/inflight-lock.js";
import { mcnemarExact } from "#src/lib/paired-trial.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("test/routing/paired-trial-outcome-accounting.test.ts keeps incomplete assignments in advisory outcome coverage", async (t) => {
  const stateDir = ownedFixtureDir(t, "paired-trial-outcome-accounting").dir;
  const lane = "paired-trial";
  const assignment = (id: string) => ({ lane, step: "worker.assignment", run_id: `paired-${id}`,
    worker_assignment: { id, selected: { provider: "codex", model: "pin" } } });
  const attempt = (id: string, fields: Record<string, unknown> = {}) => ({
    lane, step: "worker.attempt", selection_assignment_id: id,
    served_model: "pin", tokens: { input: 2, output: 1 }, total_cost_usd: 1, ...fields,
  });

  const observed = Array.from({ length: 14 }, (_, i) => {
    const id = String(i);
    return [assignment(id), attempt(id, { success: i % 2 === 0 })];
  }).flat();
  const rows = [...observed, assignment("interrupted"), attempt("interrupted", orphanedAttemptFields("interrupted", "inflight-lock-sweep")),
    assignment("pending"), assignment("missing"), assignment("mismatched"), assignment("legacy"), attempt("legacy"),
    assignment("unknown"), attempt("unknown", { success: "false" }),
    attempt("no-matching-assignment", { success: true }), attempt("mismatched", { success: false, assignment_observed: false }),
    { lane, step: "paired_trial.attempt", selection_assignment_id: "missing", outcome: "pass" },
  ];

  const filed: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const pass = await whilePairedCopyLive(join(stateDir, "inflight"), "paired-pending", async () => runEvidenceCoverageGardener({
    stateDir, clock: fixedClock(Date.parse("2026-12-16T00:00:00Z")), readRows: () => ({ ok: true, rows }),
    file: (followup) => { if (followup.field === "outcome") filed.push(followup.raw); },
    log: (step, fields) => logs.push({ step, ...fields }),
  }));

  const gap = pass.gaps.find(({ field }) => field === "outcome");
  assert.equal(gap?.kind, "below-floor");
  assert.deepEqual([gap?.observed, gap?.denominator, gap?.floor], [15, 20, 0.8]);
  assert.deepEqual(logs.find(({ step }) => step === "evidence_coverage.pass")?.paired_trial_outcomes, {
    assignmentsWithoutTerminal: 3, pending: 1, unexplained: 2, interrupted: 1, joinedOutcomeUnknown: 2, unmatchedTerminals: 2,
  });
  assert.equal(filed.length, 1);
  assert.match(filed[0]!, /1 pending.*2 unexplained.*2 joined terminals with unknown outcome/);
  assert.match(filed[0]!, /This follow-up never gates a PR or blocks work/);

  assert.deepEqual(mcnemarExact([{ paid: "pass", control: "fail" }, { paid: "pass", control: "pass" }]),
    { pairs: 2, bothPass: 1, paidOnly: 1, controlOnly: 0, bothFail: 0, discordant: 1, pValue: 1 });
});
