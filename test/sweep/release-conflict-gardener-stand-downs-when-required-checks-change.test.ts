import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { conflictGardenPass } from "#src/lib/garden-registry.js";
import { runSweep, type OpenPrView } from "#src/lib/sweep.js";

// W1-T15617: the conflict gardener's stand-down read keyed only on head, task contract and PR body, so a moved checksState
// or red required-check set could never release a held seed. The gardener skips a PR whose sweep act still holds
// ("sweep acted at this head"); a released seed is read back as ended, so that skip reason is the observable.

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 24);
const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
const TASK = "W1-T1";
const HEAD = "head-1";
const RUN = "conflict-garden-fixture";
const SWEEP_ACTED = "sweep acted at this head";

const basePr = (extra: Partial<OpenPrView>): OpenPrView => ({
  prNumber: 1, prUrl: "https://github.com/acme/remudero/pull/1", headSha: HEAD, mergeableState: "dirty",
  checksState: "none", reviewState: "none", unmetCriteria: [], priorStrikes: 0,
  autoMergeArmed: false, createdAt: at(-48), lastActivityAt: at(-12),
  taskId: TASK, headRefName: `run-${TASK}-1`, ...extra,
});

/** A newest fix rung that stood down at HEAD having read `read`, under an acted sweep seed at the same head. */
const heldRows = (read: Record<string, unknown>): Record<string, unknown>[] => [
  { step: "sweep.disposed", pr_number: 1, head_sha: HEAD, merge_state: "dirty", blocker: "conflict", ts: at(-12) },
  { step: "fix.dispatch", task_id: TASK, run_id: "earlier-run", pr_number: 1, head_sha: HEAD, ts: at(-8) },
  { step: "fix.stood_down", task_id: TASK, run_id: "earlier-run", pr_number: 1, head_sha: HEAD, outcome: "stood_down",
    site: "rung.strike", reason: "empty CI evidence", ts: at(-7), read_head_sha: HEAD, read_contract_revision: "rev-1", ...read },
  { step: "sweep.disposed", task_id: TASK, run_id: RUN, pr_number: 1, head_sha: HEAD, disposition: "blocked-fixable", acted: true, ts: at(-6) },
];

/** One full sweep over `pr`; the gardener's skip reasons for it, and what the sweep itself dispatched. */
async function gardenSkips(t: { after: (fn: () => void) => void }, pr: OpenPrView, read: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-conflict-garden-hold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows = heldRows(read);
  writeFileSync(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  await runSweep([pr], {
    runId: RUN, ledgerPath, repairAdmissionSurface: "full", actionable: () => false,
    now: () => NOW, readMainTip: () => "main", readLedger: () => rows,
    readTaskContractRevision: () => "rev-1",
    appendLine: (_path, row) => {
      rows.push(row);
      appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
    },
    continueReviewAdmissions: Object.assign(() => false, { conflictGarden: conflictGardenPass }),
    conflictGardenRepository: {
      prPrefix: "https://github.com/acme/remudero/pull/",
      ownerAtHead: async () => ({ headRepoFork: false }), hasFixClaim: () => false, reverted: async () => false,
    },
    rereadPrAtAct: async () => pr,
    regenerateConflict: async () => ({ outcome: "fell-through", reason: "not under test", paths: [] }),
    arm: () => {}, close: () => {}, dispatchFix: () => false, escalate: () => {},
  });
  const report = rows.findLast(row => row.step === "conflict_garden.report");
  assert.ok(report, "the full sweep reached the conflict gardener");
  return ((report.skipped ?? []) as { pr_number: number; reason: string }[]).filter(skip => skip.pr_number === 1).map(skip => skip.reason);
}

test("W1-T15617 criterion 1: a conflict gardener releases the held seed when checksState changes", async t => {
  const read = { read_checks_state: "pending" };
  const skips = await gardenSkips(t, basePr({ checksState: "red" }), read);
  assert.ok(!skips.includes(SWEEP_ACTED), `the settled checksState released the seed: ${JSON.stringify(skips)}`);
});

test("W1-T15617 criterion 2: a conflict gardener releases the held seed when the red required checks change", async t => {
  const read = { read_checks_state: "red", read_red_checks: ["coverage-ratchet"] };
  const skips = await gardenSkips(t, basePr({ checksState: "red", redRequiredChecks: ["lint"] }), read);
  assert.ok(!skips.includes(SWEEP_ACTED), `the changed red set released the seed: ${JSON.stringify(skips)}`);
});

test("W1-T15617 criterion 3: a conflict gardener keeps the stand-down held when all read inputs are unchanged", async t => {
  const read = { read_checks_state: "red", read_red_checks: ["coverage-ratchet"] };
  const skips = await gardenSkips(t, basePr({ checksState: "red", redRequiredChecks: ["coverage-ratchet"] }), read);
  assert.ok(skips.includes(SWEEP_ACTED), `the unchanged inputs keep the hold: ${JSON.stringify(skips)}`);
});

test("W1-T15617 criterion 1: a conflict gardener releases the held seed when checksState changes from red to pending on a rerun", async t => {
  const read = { read_checks_state: "red", read_red_checks: ["coverage-ratchet"] };
  const skips = await gardenSkips(t, basePr({ checksState: "pending", redRequiredChecks: ["coverage-ratchet"] }), read);
  assert.ok(!skips.includes(SWEEP_ACTED), `a same-head rerun moved checksState and released the seed: ${JSON.stringify(skips)}`);
});
