// W1-T16965: a recon task whose question is "what did run X write" or "which failure-shaped steps fired" cannot name
// exact steps up front, so its ledger_evidence selects rows by run id or by a step pattern as well.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { LEDGER_EVIDENCE_DIR, renderLedgerEvidenceBlock, stageLedgerEvidence } from "#src/lib/ledger-evidence.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-15T00:00:00.000Z");
const iso = (hoursAgo: number) => fixedClock(NOW - hoursAgo * 3_600_000).iso();
const RUN = "work-fix-dispatch-W1-T1-1796494309684-ebf3";

function fixture() {
  const ledger = writeLedger([
    { ts: iso(1), step: "ci-friction.remedy_escalated", run_id: "GARDEN-ci-friction-1", source_run: RUN },
    { ts: iso(2), step: "fix.dispatch", run_id: RUN },
    { ts: iso(3), step: "sweep.summary", run_id: "tick-1" },
    { ts: iso(3), step: "inbox.followup_filed", run_id: "GARDEN-inbox-2", origin: `followup:${RUN}` },
    { ts: iso(4), step: "fix.push_failed", run_id: "other-run" },
    { ts: iso(-1), step: "fix.push_failed", run_id: RUN },
  ], { rotations: [{ at: iso(5), gz: true, rows: [{ ts: iso(6), step: "scout.record_refused", run_id: RUN }] }] });
  const worktree = gitRepo({ kind: "ledger-evidence-select-wt" }).dir;
  return { ledger, worktree, done: () => { rmSync(ledger.dir, { recursive: true, force: true }); rmSync(worktree, { recursive: true, force: true }); } };
}

const rowsOf = (worktree: string) => readFileSync(join(worktree, LEDGER_EVIDENCE_DIR, "W1-T1.ledger.ndjson"), "utf8")
  .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

test("a task that names runs gets every row in its window that names those runs, and no other row", async () => {
  const f = fixture();
  try {
    const staged = await stageLedgerEvidence({ stateDir: f.ledger.dir, worktreePath: f.worktree, taskId: "W1-T1",
      spec: { steps: [], run_ids: [RUN], window_days: 1 }, nowMs: NOW });
    assert.deepEqual(rowsOf(f.worktree).map((row) => row.step).sort(), ["ci-friction.remedy_escalated", "fix.dispatch", "inbox.followup_filed", "scout.record_refused"]);
    assert.equal(staged.rows, 4);
    const block = renderLedgerEvidenceBlock(staged, "W1-T1");
    assert.match(block, new RegExp(`rows naming run ${RUN}`));
    assert.match(block, /fix\.dispatch=1/);
  } finally { f.done(); }
});

test("a step pattern selects every step it matches, and a run filter narrows that selection", async () => {
  const f = fixture();
  try {
    const staged = await stageLedgerEvidence({ stateDir: f.ledger.dir, worktreePath: f.worktree, taskId: "W1-T1",
      spec: { steps: [], step_pattern: "(?:failed|refused|escalated)$", window_days: 1 }, nowMs: NOW });
    assert.deepEqual(rowsOf(f.worktree).map((row) => row.step).sort(),
      ["ci-friction.remedy_escalated", "fix.push_failed", "scout.record_refused"]);
    assert.match(renderLedgerEvidenceBlock(staged, "W1-T1"), /steps matching \/\(\?:failed\|refused\|escalated\)\$\//);
    await stageLedgerEvidence({ stateDir: f.ledger.dir, worktreePath: f.worktree, taskId: "W1-T1",
      spec: { steps: [], step_pattern: "(?:failed|refused|escalated)$", run_ids: [RUN], window_days: 1 }, nowMs: NOW });
    assert.deepEqual(rowsOf(f.worktree).map((row) => row.step).sort(), ["ci-friction.remedy_escalated", "scout.record_refused"]);
  } finally { f.done(); }
});

test("a ledger_evidence with no selector, an empty run list or a step pattern that does not compile is refused at load", () => {
  const record = (body: string) => `- id: W1-T1\n  title: t\n  repo: remudero\n  type: recon\n  verify: auto\n  status: queued\n  attempts: 0\n  ledger_evidence:\n${body}`;
  assert.throws(() => parseTasksFromYaml(record("    window_days: 1\n"), "fixture"), /ledger_evidence requires steps/);
  assert.throws(() => parseTasksFromYaml(record("    run_ids: []\n    window_days: 1\n"), "fixture"), /ledger_evidence requires/);
  assert.throws(() => parseTasksFromYaml(record("    step_pattern: '('\n    window_days: 1\n"), "fixture"), /invalid ledger_evidence step_pattern/);
  const [task] = parseTasksFromYaml(record(`    run_ids: [${RUN}, ${RUN}]\n    step_pattern: 'failed$'\n    window_days: 3\n`), "fixture");
  assert.deepEqual(task.ledger_evidence, { steps: [], step_pattern: "failed$", run_ids: [RUN], window_days: 3 });
});
