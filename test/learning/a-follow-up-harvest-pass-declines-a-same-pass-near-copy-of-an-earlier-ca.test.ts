import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import {
  mineFollowups, recordFollowupHarvest, renderFollowupCandidates, routeFollowupsToRegistry, type LedgerRecord,
} from "#src/lib/retro.js";
import { parseFollowups } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OPEN_TITLE = "Add coverage for interrupted registry writes";
const FIRST_REQUEST = OPEN_TITLE + " after consecutive daemon restarts with recovery fixtures";
const NEAR_COPY = FIRST_REQUEST + " in integration tests.";
const FIRST_ENTRY = "sibling-1:2027-01-01T00:00:00.000Z:0";
const SECOND_ENTRY = "sibling-2:2027-01-01T00:00:00.000Z:0";
const SIBLING_REASON = `same-pass near-copy of kept follow-up ${FIRST_ENTRY}`;

function siblingReports(...requests: string[]): LedgerRecord[] {
  return requests.map((text, index) => ({
    step: "report.followups",
    ts: "2027-01-01T00:00:00.000Z",
    task_id: "W1-T12345",
    run_id: `sibling-${index + 1}`,
    entries: [{ type: "task", text }],
  }));
}

test("W1-T20499 criterion 1: two sibling runs asking the same thing mint one candidate", () => {
  const harvest = mineFollowups(siblingReports(FIRST_REQUEST, NEAR_COPY));
  assert.deepEqual(harvest.candidates.map((candidate) => candidate.entryId), [FIRST_ENTRY]);
});

test("W1-T20499 criterion 2: the declined near-copy is listed in deduped and names the entry it merged into", () => {
  const harvest = mineFollowups(siblingReports(FIRST_REQUEST, NEAR_COPY));
  assert.deepEqual(harvest.deduped.map(({ entryId, siblingOf }) => ({ entryId, siblingOf })), [
    { entryId: SECOND_ENTRY, siblingOf: FIRST_ENTRY },
  ]);
  const rows: LedgerRecord[] = [];
  recordFollowupHarvest(harvest, { ledgerPath: "unused", writeLedger: (_path, row) => { rows.push(row); } });
  assert.deepEqual(rows.filter((row) => row.step === "followup.deduped"), [{
    run_id: "sibling-2",
    task_id: "W1-T12345",
    step: "followup.deduped",
    entry_id: SECOND_ENTRY,
    type: "task",
    text: NEAR_COPY,
    reason: SIBLING_REASON,
  }]);
  assert.ok(renderFollowupCandidates(harvest).includes(`"${NEAR_COPY}" — ${SIBLING_REASON}`));
});

test("W1-T20499 criterion 3: the near-copy pair reaches the registry as exactly one proposal", (t) => {
  const { dir } = ownedFixtureDir(t, "followup-sibling-routing");
  const registryPath = join(dir, "inbox-proposals.json");
  const harvest = mineFollowups(siblingReports(FIRST_REQUEST, NEAR_COPY));
  const outcomes = routeFollowupsToRegistry(harvest, { registryPath });
  assert.deepEqual(loadProposalRegistry(registryPath).map((proposal) => proposal.id), [`followup:${FIRST_ENTRY}`]);
  const declined = outcomes.find(({ candidate }) => candidate.entryId === SECOND_ENTRY);
  assert.deepEqual(declined, {
    candidate: harvest.deduped[0],
    routed: false,
    arm: "title-dedup",
    reason: SIBLING_REASON,
  });
});

test("W1-T20499 criterion 6: two same-pass requests that differ only in a number both still mint", () => {
  const first = "Add coverage for interrupted registry writes after 3 daemon restarts";
  const second = first.replace("3", "5");
  const harvest = mineFollowups(siblingReports(first, second, first));
  assert.deepEqual(harvest.candidates.map(({ text }) => text), [first, second]);
  assert.deepEqual(harvest.deduped.map(({ siblingOf }) => siblingOf), [FIRST_ENTRY]);
});

test("W1-T20499 criterion 7: an open-title match keeps its own title-dedup reason", (t) => {
  const { dir } = ownedFixtureDir(t, "followup-open-title");
  const harvest = mineFollowups(siblingReports(FIRST_REQUEST, OPEN_TITLE, NEAR_COPY), [OPEN_TITLE]);
  assert.deepEqual(harvest.deduped.map(({ text, siblingOf }) => ({ text, siblingOf })), [
    { text: OPEN_TITLE, siblingOf: undefined },
    { text: NEAR_COPY, siblingOf: FIRST_ENTRY },
  ]);
  const outcomes = routeFollowupsToRegistry(harvest, { registryPath: join(dir, "inbox-proposals.json") });
  assert.deepEqual(outcomes.find(({ candidate }) => candidate.entryId === SECOND_ENTRY), {
    candidate: harvest.deduped[0],
    routed: false,
    arm: "title-dedup",
    reason: "already declined by mineFollowups' own followupMatchesTitle dedup arm (harvest.deduped)",
  });
});

test("W1-T20499 criterion 8: re-mining a pass with a declined near-copy is a no-op", () => {
  const records = siblingReports(FIRST_REQUEST, NEAR_COPY);
  const firstPass = mineFollowups(records);
  assert.deepEqual(firstPass.harvestLines.map(({ step }) => step), ["followup.harvested", "followup.deduped"]);
  recordFollowupHarvest(firstPass, { ledgerPath: "unused", writeLedger: (_path, row) => { records.push(row); } });
  assert.deepEqual(mineFollowups(records), { candidates: [], deduped: [], harvestLines: [] });
});

test("record lookups with distinct second actions survive same-pass deduplication", (t) => {
  const lookup = "Locate W1-T13590’s task record, because the supplied path is absent from this checkout";
  const repair = `${lookup}. Fix the dispatcher that supplied it.`;
  const coverage = `${lookup}. Test the dispatcher that supplied it.`;
  const requests = [lookup, repair, coverage, repair];
  const records = siblingReports(...requests).map((record, i) => ({
    ...record,
    entries: parseFollowups(`## Follow-ups\n\nresearch: ${requests[i]}`),
  }));
  const harvest = mineFollowups(records);
  assert.deepEqual(harvest.candidates.map(({ text }) => text), [lookup, repair, coverage]);
  assert.deepEqual(harvest.deduped.map(({ siblingOf }) => siblingOf), [SECOND_ENTRY]);

  const { dir } = ownedFixtureDir(t, "followup-lookup-routing");
  const outcomes = routeFollowupsToRegistry(harvest, { registryPath: join(dir, "inbox-proposals.json") });
  assert.deepEqual(outcomes.filter(({ routed }) => routed).map(({ candidate }) => candidate.text), [repair, coverage]);
  const lookupOutcome = outcomes.find(({ candidate }) => candidate.entryId === FIRST_ENTRY);
  assert.ok(lookupOutcome && !lookupOutcome.routed);
  assert.equal(lookupOutcome.arm, "record-lookup");
});
