/**
 * W1-T18886 — the daily site update never publishes an incomplete source as complete.
 *
 * A field-note window is published once and never reopened, so it waits while a source it names has unread days. The
 * decision-model figures carry one date, and the page prints it as the end of the evidence, so the source that ends
 * first sets it. Nothing new is published: both use fields the site already reads.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveDecisionModelsInput } from "#src/lib/field-trials-decision-models.js";
import {
  buildModelFieldNoteCandidate, LEDGER_LINES_FULL_REASON, LEDGER_NOT_PROVIDED_REASON, sourceEndsAt,
  type ModelFieldNoteInput, type SourceLedgerCoverage,
} from "#src/lib/field-trials-field-note.js";
import { decisionModelsSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";

const ms = Date.parse;
const NOW = "2026-12-25T06:00:00.000Z";
const whole: SourceLedgerCoverage = { state: "observed", reason: null, unreadSources: 0, newestTs: "2026-12-25T05:59:00.000Z" };
/** What the read of 2026-12-24 looked like: every file after 12-04 unread. */
const cutShort: SourceLedgerCoverage = { state: "observed-partial", reason: "ledger-source-unreadable", unreadSources: 2, newestTs: "2026-12-04T14:38:10.811Z",
  unreadArchives: ["ledger.2026-12-04T17-06-22-337Z.ndjson.gz", "ledger.ndjson"] };
const quiet: SourceLedgerCoverage = { ...whole, newestTs: "2026-12-21T09:00:00.000Z" };
const failed: SourceLedgerCoverage = { state: "unavailable", reason: "ledger-read-failed", unreadSources: 0, newestTs: null };
const absent: SourceLedgerCoverage = { ...failed, reason: LEDGER_NOT_PROVIDED_REASON };

const consent: FieldTrialsConsent = { version: "field-trials-consent-v1", repos: ["remudero", "remudero-console"].map((name) => (
  { repo: `craigoley/${name}`, rights: "aggregate-opt-in", receipt: `owner-2026-10-27-${name}` })) };
const sourcesOf = (core: SourceLedgerCoverage, console: SourceLedgerCoverage = whole) => [
  { label: "core", repo: "craigoley/remudero", ledger: core }, { label: "console", repo: "craigoley/remudero-console", ledger: console }];

function note(core: SourceLedgerCoverage, console?: SourceLedgerCoverage) {
  const counts = { assigned: 40, servedKnown: 40, callOutcomeKnown: 40, verifiedOutcomes: 0, verifiedSuccesses: 0 };
  return buildModelFieldNoteCandidate({ snapshot: { state: "observed", asOf: NOW, privateKeys: [], provenance: { sources: sourcesOf(core, console) },
    families: { adoption: { "console|w|2026-12-23|src": { inputHash: "h", cells: { bySelected: { "model-a": counts } } } } } },
  consent, registry: { revision: "r", entries: ["remudero", "remudero-console"].map((repository) => (
    { repository, state: "active", scope: "aggregate-public", approvedOn: "2026-09-25", approvedBy: "owner" })) },
  windows: { version: "field-note-windows-v1", windows: [{ releaseId: "fn-1", windowStart: "2026-12-20T00:00:00.000Z", windowEnd: "2026-12-22T00:00:00.000Z",
    sourceRepos: ["remudero"], sourceDigest: "", consentReceipts: [], createdAt: NOW }] }, salt: "s", nowIso: NOW } as ModelFieldNoteInput);
}

test("W1-T18886 criterion 1: a field note waits while a source it names has unread days in the window", () => {
  const held = { state: "withheld", reason: "source-incomplete-in-window" };
  assert.deepEqual([note(cutShort), note(failed), note({ ...whole, state: "observed-partial", reason: LEDGER_LINES_FULL_REASON, newestTs: "2026-12-23T10:00:00.000Z" })],
    [held, held, held]);
  // Only files cut before the window, or a gap after it, are missing: the window itself is whole.
  assert.equal(note({ ...cutShort, unreadSources: 1, unreadArchives: ["ledger.2026-12-04T17-06-22-337Z.ndjson.gz"], newestTs: whole.newestTs }).state, "candidate");
  assert.equal(note({ ...cutShort, unreadSources: 1, unreadArchives: ["ledger.ndjson"], newestTs: "2026-12-25T03:00:00.000Z" }).state, "candidate");
});

test("W1-T18886 criterion 2: a quiet source read to its end holds nothing back", () => {
  const result = note(whole, quiet);
  assert.deepEqual(result.state === "candidate" && result.candidate.note.sourceRepos, ["remudero", "remudero-console"]);
  assert.equal(sourceEndsAt(quiet, ms("2026-12-22T00:00:00.000Z")), null);
  assert.equal(sourceEndsAt(undefined, 0), null);
});

test("W1-T18886 criterion 3: a source with no ledger on this host is not named in the note", () => {
  const result = note(absent);
  assert.deepEqual(result.state === "candidate" && [result.candidate.note.sourceRepos, result.candidate.withheld.sources.map((source) => source.reason)],
    [["remudero-console"], [LEDGER_NOT_PROVIDED_REASON]]);
});

const cell = (source: string, newestAt: string) => ({ source, basis: "live", role: "fix-progress", model: "judge-a", modelSurface: "text", side: "primary",
  period: "2026-11-30", newestAt, agreement: { compared: 0, agreed: 0 }, settled: { settled: 20, correct: 15, abstained: 0, settledUsd: null,
    paired: { answers: 0, onlyModelRight: 0, onlyPrimaryRight: 0 }, byClass: { progress: { settled: 20, correct: 15 } } } });

test("W1-T18886 criterion 4: decision-model figures are dated by the source that ends first", async () => {
  const cells = [cell("core", "2026-12-04T13:00:00.000Z"), cell("console", "2026-12-25T04:00:00.000Z")];
  const pass = async (core: SourceLedgerCoverage) => (await decisionModelsSource({ consent, readTriageLines: async () => [],
    snapshot: { asOf: NOW, provenance: { sources: sourcesOf(core) }, families: { judges: Object.fromEntries(cells.map((entry, i) => [`k${i}`, { cells: entry }])) } } as never,
    sources: [{ label: "core", repo: "craigoley/remudero", dir: "/core" }, { label: "console", repo: "craigoley/remudero-console", dir: "/console" }] })).derivation;
  const asOf = async (core: SourceLedgerCoverage) => { const got = await pass(core); return got.state === "derived" ? got.input.asOf : got; };
  assert.equal(await asOf(cutShort), cutShort.newestTs);
  // A gap ends the source at its first unread file, although newer rows were read.
  assert.equal(await asOf({ ...cutShort, unreadSources: 1, unreadArchives: ["ledger.2026-12-10T08-00-00-000Z.ndjson.gz"], newestTs: whole.newestTs }), "2026-12-10T08:00:00.000Z");
  for (const complete of [whole, quiet, absent]) assert.equal(await asOf(complete), "2026-12-25T04:00:00.000Z");
  assert.deepEqual(await asOf(failed), { state: "withheld", reason: "source-incomplete-from-window-start" });
  // The pure derivation without a coverage reading dates the figures by their evidence, as before.
  const plain = deriveDecisionModelsInput({ asOf: NOW, cells: cells as never, triage: [], triageRequests: [] });
  assert.equal(plain.state === "derived" && plain.input.asOf, "2026-12-25T04:00:00.000Z");
});
