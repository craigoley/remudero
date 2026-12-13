/**
 * W1-T16752 — A FINDING THE FLEET LANE HANDED TO `rmd approve` AND SAW RATIFIED STAYS DECIDED IN THE LANE'S OWN STORE.
 *
 * OBSERVED 2026-12-04..12-11: codeql-quality:js/misleading-indentation-after-control-statement was ratified four times
 * into four queued tasks with one title. Its registry entry is kept after ratification (`retainAfterRatification`),
 * and the lane's store entry, once its hand-off settled on ratify.approved, read {decision, ts, draft}: nothing in it
 * said the hand-off was ratified. A day later the only hold left was the ratify.approved row in the LIVE ledger, and
 * once that row rotated out the lane filed the finding again.
 *
 * Every fixture here is built through the files the lane reads: the classification snapshot, the proposal registry,
 * the draft cache, the lane's store, the live ledger and the rotated archives the ledger union reads.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { draftFingerprint, fleetLaneStorePath, readFleetLaneStore, triageFleetLane, triageFleetLaneAsync, writeClassificationSnapshot,
  type DecisionStore, type FleetLaneDeps } from "#src/lib/fleet-lane.js";
import { BAND_MEANING_REPLAY_STORE, type BandMeaningReplayStore } from "#src/lib/inbox-replay.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ID = "codeql-quality:js/misleading-indentation-after-control-statement";
const RULE = "js/misleading-indentation-after-control-statement";

/** The registry entry as src/lib/codeql-quality-intake.ts writes it (the host's state/inbox-proposals.json, 12-12). */
const PROPOSAL = {
  id: ID,
  summary: `CodeQL quality debt for rule ${RULE}: 1 open alert tagged quality and maintainability (#1443). Propose one bounded cleanup task ` +
    `for this rule; do not auto-fix or dismiss alerts.\nCodeQL-Snapshot: ${JSON.stringify({ proposalId: ID, ruleId: RULE, alertNumbers: ["1443"] })}`,
  evidenceAnchors: [],
  retainAfterRatification: true,
};

/** A cached draft, as the inbox draft rung stores a {@link DraftedCandidate}. */
const DRAFT = {
  proposalId: ID,
  fragmentYaml: [
    "- id: NEW-1",
    '  title: "Correct misleading indentation in CodeQL alert #1443"',
    "  repo: remudero",
    "  depends_on: []",
    "  type: implement",
    "  verify: auto",
    "  status: queued",
    "  attempts: 0",
    "",
  ].join("\n"),
  stampLine: `- ${ID} (CodeQL quality debt) — RATIFIED -> NEW-1.`,
  anchorFingerprint: "",
};
const DRAFT_FP = draftFingerprint(DRAFT)!;

// The fourth filing's timeline (12-11): the lane's decision, the gateway's child, its ratify.approved receipt.
const DECIDED = "2026-12-11T20:30:31.109Z";
const STARTED = "2026-12-11T20:30:33.004Z";
const APPROVED = "2026-12-11T20:34:12.318Z";
const EXITED = "2026-12-11T20:34:13.551Z";
const ROTATED = "2026-12-12T03:00:00.000Z";
const PR_URL = "https://github.com/craigoley/remudero-ops/pull/2873";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ms = (iso: string) => Date.parse(iso);

type Row = Record<string, unknown>;

/** The rows one `rmd approve` hand-off leaves: the gateway's start and exit, and the approve's own receipt. */
function handoffRows(opts: { approvedAt?: string; startedAt?: string; exitedAt?: string } = {}): Row[] {
  const approvedAt = opts.approvedAt ?? APPROVED;
  const sha = "5a6e7567a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5";
  return [
    { ts: opts.startedAt ?? STARTED, run_id: `PANEL-${ms(opts.startedAt ?? STARTED)}`, task_id: ID, step: "ratify.cli_started", origin: "ratify-gateway",
      verb: "approve", pid: 2268334, log: `approve-${ID.replace(/[^\w.-]+/g, "_")}-1796349241000.log`, sha },
    { ts: approvedAt, host: "9b64d9c42fdd", actor_pid: 2268334, run_id: `APPROVE-${ID}-${ms(approvedAt)}`, task_id: ID, step: "ratify.approved",
      pr_url: PR_URL, pr_number: 2873, branch: `run-APPROVE-codeql-quality-js-misleading-indentation-after-control-statement-${ms(approvedAt)}-fdad2fefb082`,
      actor: "daemon" },
    { ts: opts.exitedAt ?? EXITED, run_id: `PANEL-${ms(opts.exitedAt ?? EXITED)}`, task_id: ID, step: "ratify.cli_exited", origin: "ratify-gateway",
      verb: "approve", code: 0, signal: null, log: `approve-${ID.replace(/[^\w.-]+/g, "_")}-1796349241000.log`, sha },
  ];
}

/** Rows of other work, so no ledger file the lane reads is empty. */
const otherRow = (ts: string): Row => ({ ts, run_id: `run-W1-T16700-${ms(ts)}`, task_id: "W1-T16700", step: "run.start" });

interface Lane {
  stateDir: string;
  ledgerPath: string;
  approved: string[];
  deps: (at: string | number) => FleetLaneDeps;
  classify: (state: string) => void;
  entry: () => DecisionStore[string] | undefined;
  /** Rows written to the live ledger after the ones already there. */
  append: (rows: Row[]) => void;
  /** The live ledger rotates: an archive named for `at` takes `archived`, and the live file holds only `live`. */
  rotate: (at: string, archived: Row[], live: Row[]) => string;
}

function lane(t: TestContext, store: DecisionStore = {}, live: Row[] = [otherRow("2026-12-11T20:00:00.000Z")]): Lane {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t16752-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ledger = writeLedger(live, { dir: stateDir });
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [PROPOSAL] }));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify({ [ID]: DRAFT }));
  writeFileSync(fleetLaneStorePath(stateDir), JSON.stringify(store) + "\n");
  const classify = (state: string) => writeClassificationSnapshot(stateDir, [{ proposalId: ID, state, displayOwner: "fleet" }], fixedClock(ms(DECIDED) - MIN));
  classify("ready");
  const approved: string[] = [];
  return {
    stateDir,
    ledgerPath: ledger.path,
    approved,
    deps: (at) => ({
      stateDir, ledgerPath: ledger.path, mergedLastDay: () => 5, approve: (id) => void approved.push(id),
      handoffInFlight: () => false, isPidAlive: () => false, originMainSha: () => "5a6e7567a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5",
      clock: fixedClock(typeof at === "number" ? at : ms(at)),
    }),
    classify,
    entry: () => readFleetLaneStore(stateDir)[ID],
    append: (rows) => appendFileSync(ledger.path, rows.map((r) => JSON.stringify(r) + "\n").join("")),
    rotate: (at, archived, liveRows) => {
      writeLedger(liveRows, { dir: stateDir, rotations: [{ at, rows: archived, gz: true }] });
      return join(stateDir, `ledger.${at.replace(/[:.]/g, "-")}.ndjson.gz`);
    },
  };
}

const liveRows = (l: Lane): Row[] => readFileSync(l.ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);

test("W1-T16752 criterion 1: a finding the lane saw ratified is not filed again once its ratify.approved row has left the live ledger", (t) => {
  const l = lane(t);
  // The lane files the ready, drafted finding and hands it to `rmd approve`.
  assert.deepEqual(triageFleetLane(l.deps(DECIDED)).filed, [ID], "positive control: the ready draft is filed");
  assert.deepEqual(l.approved, [ID]);
  assert.equal(l.entry()?.handoff, "pending");
  assert.equal(l.entry()?.draft, DRAFT_FP);

  // The approve opens its plan PR; the next pass settles the hand-off on that receipt.
  l.append(handoffRows());
  l.classify("ratified");
  triageFleetLane(l.deps(ms(APPROVED) + 5 * MIN));
  const settled = l.entry();
  assert.equal(settled?.handoff, undefined, "the hand-off settled");

  // Later the live ledger holds only newer rows, and no rotation the union lists holds the receipt any more; the
  // classifier, which saw ratified only through that row, calls the still-registered proposal ready again.
  writeLedger([otherRow(ROTATED), otherRow("2026-12-12T20:00:00.000Z")], { dir: l.stateDir });
  assert.equal(liveRows(l).some((r) => r.step === "ratify.approved"), false, "fixture: the live ledger has no receipt for it");
  l.classify("ready");

  const later = triageFleetLane(l.deps(ms(DECIDED) + DAY + 30 * MIN));
  assert.deepEqual(later.filed, [], "a day past the decision, the ratified finding is not filed again");
  assert.deepEqual(l.approved, [ID], "rmd approve ran once");
  assert.deepEqual(triageFleetLane(l.deps(ms(DECIDED) + 8 * DAY)).filed, [], "and a week later it is still decided");
  assert.equal(liveRows(l).some((r) => r.step === "fleet_lane.decided" && r.task_id === ID), false, "no second decision is written for it");
  assert.deepEqual(l.entry()?.approved, { ts: APPROVED, pr_url: PR_URL }, "the store remembers the approval its hand-off settled on");
});

test("W1-T16752 criterion 2: a store entry settled before the approval mark is held by the archived ratify.approved row, and keeps the mark", async (t) => {
  // The host's entry on 12-12: a settled file decision, more than a day old, with no mark.
  const legacy: DecisionStore = { [ID]: { decision: "file", ts: DECIDED, draft: DRAFT_FP } };
  const decided: Row = { ts: DECIDED, run_id: `PANEL-${ms(DECIDED)}`, task_id: ID, step: "fleet_lane.decided", origin: "fleet-lane",
    decision: "file", reason: "The fleet turned this finding into planned work." };
  const l = lane(t, legacy);
  const archive = l.rotate(ROTATED, [otherRow("2026-12-11T20:00:00.000Z"), decided, ...handoffRows()], [otherRow(ROTATED), otherRow("2026-12-12T20:00:00.000Z")]);
  assert.equal(liveRows(l).some((r) => r.step === "ratify.approved"), false, "fixture: the receipt lives only in the archive");

  const pass = await triageFleetLaneAsync(l.deps("2026-12-12T21:00:00.000Z"));
  assert.deepEqual(pass.filed, [], "the archived receipt holds the finding");
  assert.deepEqual(l.approved, []);
  assert.deepEqual(l.entry(), { decision: "file", ts: DECIDED, draft: DRAFT_FP, approved: { ts: APPROVED, pr_url: PR_URL } },
    "the pass records the mark on the entry");

  // The next pass reads no archive for it: with the archive gone, the mark alone holds it.
  rmSync(archive);
  assert.deepEqual(triageFleetLane(l.deps("2026-12-13T21:00:00.000Z")).filed, []);
  assert.deepEqual(l.approved, []);

  // CONTROL: the same entry with no receipt anywhere the union reads is filed, exactly as before.
  const bare = lane(t, legacy);
  bare.rotate(ROTATED, [otherRow("2026-12-11T20:00:00.000Z"), decided], [otherRow(ROTATED)]);
  assert.deepEqual(triageFleetLane(bare.deps("2026-12-12T21:00:00.000Z")).filed, [ID], "no receipt: filed again, as on origin/main");
  assert.equal(bare.entry()?.approved, undefined);

  // CONTROL: a receipt from before the decision answered an earlier hand-off, not this one.
  const earlier = lane(t, legacy);
  earlier.rotate(ROTATED, [...handoffRows({ startedAt: "2026-12-08T18:45:00.000Z", approvedAt: "2026-12-08T18:49:00.000Z", exitedAt: "2026-12-08T18:49:01.000Z" }), decided],
    [otherRow(ROTATED)]);
  assert.deepEqual(triageFleetLane(earlier.deps("2026-12-12T21:00:00.000Z")).filed, [ID], "an older receipt does not hold a newer decision");
});

test("W1-T16752 criterion 3: a refused or unrecorded hand-off is retried as before, and a band-replay re-offer still releases an approved finding", (t) => {
  // A refused hand-off, past its refusal hold, with a later ratify.approved for the same id in the archive.
  const refused = lane(t, { [ID]: { decision: "file", ts: DECIDED, draft: DRAFT_FP, refused: { count: 1, draft: DRAFT_FP } } });
  refused.rotate(ROTATED, handoffRows(), [otherRow(ROTATED)]);
  assert.deepEqual(triageFleetLane(refused.deps(ms(DECIDED) + DAY + 30 * MIN)).filed, [ID], "a refused finding retries after its hold, as on origin/main");
  assert.equal(readFleetLaneStore(refused.stateDir)[ID]?.approved, undefined);

  // A hand-off the lane settled on a refusal (rmd approve's ratify.approve_refused row) is retried after its hold.
  const settledRefusal = lane(t);
  triageFleetLane(settledRefusal.deps(DECIDED));
  settledRefusal.append([{ ts: APPROVED, run_id: `APPROVE-${ID}-${ms(APPROVED)}`, task_id: ID, step: "ratify.approve_refused", state: "not_ready",
    reason: `rmd approve: refusing to file ${ID} — it is NOT-READY` }]);
  triageFleetLane(settledRefusal.deps(ms(APPROVED) + 5 * MIN));
  assert.deepEqual(settledRefusal.entry()?.refused, { count: 1, draft: DRAFT_FP }, "fixture: the hand-off settled on its refusal");
  assert.equal(settledRefusal.entry()?.approved, undefined, "a refusal leaves no approval mark");
  assert.deepEqual(triageFleetLane(settledRefusal.deps(ms(DECIDED) + DAY + 30 * MIN)).filed, [ID], "a settled refusal retries after its hold, as on origin/main");

  // A hand-off that left no outcome, likewise with a later receipt archived.
  const unrecorded = lane(t, { [ID]: { decision: "file", ts: DECIDED, draft: DRAFT_FP, unrecorded: { sha: "5a6e7567a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5", count: 1 } } });
  unrecorded.rotate(ROTATED, handoffRows(), [otherRow(ROTATED)]);
  assert.deepEqual(triageFleetLane(unrecorded.deps(ms(DECIDED) + 2 * DAY)).filed, [ID], "an unrecorded hand-off is released, as on origin/main");

  // An approved decision the band replay re-offered after: the re-offer releases it and it is filed again.
  const reoffered = lane(t);
  triageFleetLane(reoffered.deps(DECIDED));
  reoffered.append(handoffRows());
  triageFleetLane(reoffered.deps(ms(APPROVED) + 5 * MIN));
  assert.equal(reoffered.entry()?.handoff, undefined, "fixture: the hand-off settled on its receipt (criterion 1 pins the mark it leaves)");
  reoffered.rotate(ROTATED, liveRows(reoffered), [otherRow(ROTATED)]);
  const replay: BandMeaningReplayStore = { seededAt: "2026-12-01T00:00:00.000Z", refiledRule: "ratify.approved", proposals: {
    [ID]: { family: "codeql-quality", invalidatedAt: "2026-12-12T04:00:00.000Z", reofferedAt: "2026-12-12T04:00:00.000Z",
      outcome: { outcome: "skipped_superseded", at: "2026-12-12T04:00:01.000Z" } },
  } };
  writeFileSync(join(reoffered.stateDir, BAND_MEANING_REPLAY_STORE), JSON.stringify(replay, null, 2));
  assert.deepEqual(triageFleetLane(reoffered.deps("2026-12-12T05:00:00.000Z")).filed, [ID], "a re-offer after the decision releases it within the day");
  assert.deepEqual(reoffered.approved, [ID, ID]);
  assert.equal(reoffered.entry()?.approved, undefined, "the new decision starts without a mark");

  // The same re-offer releases an unmarked decision whose receipt is archived: the union read never holds it.
  const legacy = lane(t, { [ID]: { decision: "file", ts: DECIDED, draft: DRAFT_FP } });
  legacy.rotate(ROTATED, handoffRows(), [otherRow(ROTATED)]);
  writeFileSync(join(legacy.stateDir, BAND_MEANING_REPLAY_STORE), JSON.stringify(replay, null, 2));
  assert.deepEqual(triageFleetLane(legacy.deps(ms(DECIDED) + DAY + 30 * MIN)).filed, [ID], "a re-offered finding is filed again, as on origin/main");
});
