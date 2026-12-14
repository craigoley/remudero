/**
 * W1-T16851 — THE RETRO LEAVES FOLLOW-UP FILING TO THE FLEET LANE.
 *
 * `rmd retro` routes harvested follow-ups to the proposal registry (state/inbox-proposals.json) and stops there. Its own
 * second filer, which drafted and filed the same followup:<entryId> proposals from the retro's checkout, is removed with
 * its ledger step: over 2026-11-15..12-13 it wrote 3,472 followup.file_refused rows and no followup.filed row, while the
 * fleet lane filed 594 of the proposals it refused.
 *
 * Criterion 1 reads no source file as text: the module's absence is an existsSync, and the baseline is parsed JSON.
 * Criterion 2 drives the real producers: a report.followups row shaped as the live ledger holds it, mineFollowups' own
 * harvest, publishFollowupHarvest's own registry write, then triageFleetLane over that registry.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { fleetLaneStorePath, readFleetLaneStore, triageFleetLane, writeClassificationSnapshot } from "#src/lib/fleet-lane.js";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import { followupProposalId, mineFollowups, parseLedger, publishFollowupHarvest } from "#src/lib/retro.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T16851 criterion 1: the retro's own follow-up filer module and its filing_gate_error baseline step are gone", () => {
  // Positive controls: the path resolves into this checkout, and the baseline parses to a non-empty write-only list.
  assert.equal(existsSync(join(REPO_ROOT, "src", "lib", "retro.ts")), true, "control: the retro's harvest module is present");
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "write-only-ledger-step-baseline.json"), "utf8")) as
    { writeOnly: string[]; recordOnly: Record<string, string> };
  assert.ok(Array.isArray(baseline.writeOnly) && baseline.writeOnly.length > 0, "control: the baseline lists write-only steps");
  assert.ok(baseline.writeOnly.includes("followup.head_unreadable"), "control: a follow-up step the retro still emits stays listed");

  assert.equal(existsSync(join(REPO_ROOT, "src", "lib", "followup-filing.ts")), false,
    "src/lib/followup-filing.ts (fileEligibleFollowups) is removed, so src/run-task.ts cannot call it and still type-check");
  assert.equal(baseline.writeOnly.includes("followup.filing_gate_error"), false, "the removed filer's step leaves the write-only baseline");
  assert.equal(Object.hasOwn(baseline.recordOnly ?? {}, "followup.filing_gate_error"), false, "and is not re-declared as a record");
});

/** A report.followups row as the live ledger holds it: the worker's run and task, its lane, its PR and head, one task entry. */
const REPORTED_AT = "2026-12-12T18:04:11.532Z";
const REPORT_ROW = {
  ts: REPORTED_AT,
  host: "0a4204bf2703",
  actor_pid: 2268334,
  run_id: "W1-T16700-1797097412204",
  task_id: "W1-T16700",
  step: "report.followups",
  lane: "build",
  pr_number: 22101,
  pr_url: "https://github.com/craigoley/remudero/pull/22101",
  head_sha: "5a6e7567a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5",
  entries: [{ type: "task", text: "teach src/lib/queue-governor.ts to read its admission window from the measured review backlog" }],
  actor: "daemon",
};

test("W1-T16851 criterion 2: a harvested follow-up is routed to the registry and the fleet lane files it exactly once", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t16851-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ledger = writeLedger([REPORT_ROW], { dir: stateDir });
  const registryPath = join(stateDir, "inbox-proposals.json");

  // The retro's half: mine the live-shaped row, publish the harvest to the registry.
  const harvest = mineFollowups(parseLedger(readFileSync(ledger.path, "utf8")));
  assert.equal(harvest.candidates.length, 1, "the row's one task entry is harvested");
  const entryId = `${REPORT_ROW.run_id}:${REPORTED_AT}:0`;
  assert.equal(harvest.candidates[0]?.entryId, entryId);
  const outcomes = publishFollowupHarvest(harvest, { registryPath, ledgerPath: ledger.path });
  const proposalId = `followup:${entryId}`;
  assert.equal(followupProposalId(harvest.candidates[0]!), proposalId);
  assert.deepEqual(outcomes.map((o) => o.routed ? o.proposalId : `refused:${o.arm}`), [proposalId], "the follow-up is routed");
  const registry = loadProposalRegistry(registryPath);
  assert.deepEqual(registry.map((p) => p.id), [proposalId], "publishFollowupHarvest wrote the proposal to inbox-proposals.json");
  assert.match(registry[0]!.summary, /W1-T16700/, "the proposal names the task that declared it");

  // The fleet lane's half: the registry as written, a ready classification and a cached draft for that proposal.
  const decidedAt = Date.parse("2026-12-12T19:00:00.000Z");
  writeClassificationSnapshot(stateDir, [{ proposalId, state: "ready", displayOwner: "fleet" }], fixedClock(decidedAt - 60_000));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify({ [proposalId]: {
    proposalId,
    fragmentYaml: ["- id: NEW-1", '  title: "Read the queue governor admission window from the measured review backlog"', "  repo: remudero",
      "  depends_on: []", "  type: implement", "  verify: auto", "  status: queued", "  attempts: 0", ""].join("\n"),
    stampLine: `- ${proposalId} (follow-up) — RATIFIED -> NEW-1.`,
    anchorFingerprint: "",
  } }));
  writeFileSync(fleetLaneStorePath(stateDir), "{}\n");
  const approved: string[] = [];
  const deps = {
    stateDir, ledgerPath: ledger.path, mergedLastDay: () => 5, approve: (id: string) => void approved.push(id),
    handoffInFlight: () => false, isPidAlive: () => false, originMainSha: () => "5a6e7567a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5",
  };

  assert.deepEqual(triageFleetLane({ ...deps, clock: fixedClock(decidedAt) }).filed, [proposalId], "the fleet lane files the routed follow-up");
  assert.deepEqual(approved, [proposalId], "rmd approve is called exactly once, with that proposal id");
  assert.equal(readFleetLaneStore(stateDir)[proposalId]?.decision, "file", "the lane records its file decision for the proposal");
});
