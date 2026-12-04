/**
 * A HEALED REVIEWER'S DEATH IS ESCALATED ONCE PER INCIDENT, ACROSS RESTARTS. W1-T14283 escalates a healed child that dies
 * before it can judge once per incident and offending sha, but kept that claim in a process-wide set: every daemon restart
 * forgot it, and the next death of the same child escalated again onto the same issue as one more observation of unchanged
 * evidence. The claim is now also recorded on the open incident in the state file, as the healed-tree conflict escalation's
 * is (W1-T13393), and an evaluation's save keeps it. A restart is the reset of the process-wide memory.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as health from "#src/lib/reviewer-health.js";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import type { MainRepairLane } from "#src/lib/main-health-rung.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const OFFENDING = "b".repeat(40);
const iso = { iso: () => "2026-12-03T05:00:00.000Z" };

function stateWithIncident(t: TestContext): { statePath: string; dir: string; incident: health.ReviewerIncident } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}healed-death-`));
  t.after(() => execFileSync("rm", ["-rf", dir]));
  const statePath = health.reviewerHealthStatePath(dir);
  const incident: health.ReviewerIncident = {
    id: "reviewer-regression-aaaaaaaaaaaa", openedAt: "2026-12-03T00:00:00.000Z", regressedSha: "a".repeat(40), regressedSeq: 2,
    bootHeadSha: null, lastHealthySha: "c".repeat(40),
    offending: { sha: OFFENDING, subject: "fix(review): a merge (#100)", pr: 100, reason: "touches src/lib/reviewer.ts" },
    signature: ["head-task-metadata-unavailable"],
    evidence: { sha: "a".repeat(40), state: "regressed", reason: null, k: 3, n: 3, baseline: { k: 0, n: 500 },
      interval: { lower: 0.2, upper: 1 }, baselineInterval: { lower: 0, upper: 0.01 }, z: 4.36 },
    issueUrl: "https://github.com/acme/remudero/issues/1",
  };
  const state = health.emptyReviewerHealthState();
  state.pooled = { k: 0, n: 500, shas: 1 };
  state.seq = 2;
  state.seededAt = "2026-12-01T00:00:00.000Z";
  state.cursor = { liveOffset: 0 };
  state.incident = incident;
  health.saveReviewerHealthState(statePath, state);
  return { statePath, dir, incident };
}

test("a healed child's death is escalated once per incident and offending sha, across a restart", (t) => {
  health.resetHealedReviewerTrees();
  t.after(() => health.resetHealedReviewerTrees());
  const { statePath, incident } = stateWithIncident(t);
  assert.equal(health.claimHealedDeathEscalation(incident, statePath), true, "the first death escalates");
  assert.equal(health.claimHealedDeathEscalation(incident, statePath), false, "a second in this process does not");
  assert.equal(health.loadReviewerHealthState(statePath).incident?.healedDeathEscalatedFor, OFFENDING, "the claim is on the incident");
  health.resetHealedReviewerTrees(); // the daemon restarts
  assert.equal(health.claimHealedDeathEscalation(incident, statePath), false, "after a restart the same death does not escalate again");
  // A re-attributed blame is new evidence: its death escalates once.
  const reblamed = { ...incident, offending: { ...incident.offending!, sha: "d".repeat(40) } };
  assert.equal(health.claimHealedDeathEscalation(reblamed, statePath), true);
  health.resetHealedReviewerTrees();
  assert.equal(health.claimHealedDeathEscalation(reblamed, statePath), false);
});

test("an evaluation's save keeps the death claim the review route recorded", async (t) => {
  health.resetHealedReviewerTrees();
  t.after(() => health.resetHealedReviewerTrees());
  const { statePath, dir, incident } = stateWithIncident(t);
  const issues: AsyncIssueGateway = { create: async () => "https://github.com/acme/remudero/issues/2", listOpen: async () => [],
    ensureLabel: async () => true, comment: async () => undefined, closeWithComment: async () => undefined };
  const lane: MainRepairLane = { openFixPr: async () => { throw new Error("no fix PR"); }, openRevertPr: async () => ({ refused: "fixture" }),
    closePr: async () => undefined };
  const escalation = { issues, ledgerPath: join(dir, "ledger.ndjson"), runId: "healed-death" };
  const git: health.GitText = async (args) => { throw new Error(`no git in this fixture: ${args[0]}`); };
  // The route records the claim while an evaluation is reading rows from the state it loaded before the claim.
  const readRows = async () => {
    assert.equal(health.claimHealedDeathEscalation(incident, statePath), true);
    return { rows: [], cursor: { liveOffset: 0 } };
  };
  await health.evaluateReviewerHealthNow({ originMainSha: null, readEvidenceJson: async () => [] }, statePath, readRows, git, escalation, lane,
    () => {}, iso);
  const after = health.loadReviewerHealthState(statePath);
  assert.equal(after.incident?.id, incident.id);
  assert.equal(after.incident?.healedDeathEscalatedFor, OFFENDING, "the evaluation's save did not drop it");
  health.resetHealedReviewerTrees();
  assert.equal(health.claimHealedDeathEscalation(incident, statePath), false);
});

test("an unwritable state file or a closed incident falls back to the process's own claim", (t) => {
  health.resetHealedReviewerTrees();
  t.after(() => health.resetHealedReviewerTrees());
  const { dir, incident } = stateWithIncident(t);
  const blocked = join(dir, "a-file");
  writeFileSync(blocked, "");
  const unwritable = health.reviewerHealthStatePath(join(blocked, "under"));
  assert.equal(health.claimHealedDeathEscalation(incident, unwritable), true, "the death still escalates");
  assert.equal(health.claimHealedDeathEscalation(incident, unwritable), false, "once in this process");
  // The state file no longer holds this incident: escalate once, record nothing.
  const other = stateWithIncident(t);
  const s = health.loadReviewerHealthState(other.statePath);
  s.incident = null;
  health.saveReviewerHealthState(other.statePath, s);
  health.resetHealedReviewerTrees();
  assert.equal(health.claimHealedDeathEscalation(other.incident, other.statePath), true);
  assert.equal(health.loadReviewerHealthState(other.statePath).incident, null);
  // Without a state path the claim is the process's alone, as before.
  health.resetHealedReviewerTrees();
  assert.equal(health.claimHealedDeathEscalation(incident), true);
  assert.equal(health.claimHealedDeathEscalation(incident), false);
});
