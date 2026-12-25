/**
 * W1-T18980 — the daily Field Trials update says so when a source could not be read to its end.
 *
 * From 2026-12-05 to 2026-12-24 the snapshot knew that core's newest days were unread. Every pass was recorded as ok, and
 * nobody was told. A source that is incomplete on two passes in a row now raises one alert, which closes when it heals.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IssueGateway } from "#src/lib/escalate.js";
import { LEDGER_NOT_PROVIDED_REASON, type SourceLedgerCoverage } from "#src/lib/field-trials-field-note.js";
import { incompleteSources } from "#src/lib/field-trials-flow.js";
import { parseRefreshSteps, recordFieldTrialsRefresh, type IncompleteSource } from "#src/lib/field-trials-refresh.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const AT = "2026-03-11T04:20:00.000Z";
const core: IncompleteSource = { source: "core", reason: "ledger-source-unreadable", completeThrough: "2026-03-04T14:38:10.811Z" };

function passes(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18980-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const created: string[] = [], closed: string[] = [];
  const issues: IssueGateway = { create: (title, body) => { created.push(`${title}\n${body}`); return `https://example.org/${created.length}`; },
    listOpen: () => [], closeWithComment: (url) => { closed.push(url); } };
  const pass = (incomplete?: readonly IncompleteSource[]) => recordFieldTrialsRefresh({ outDir: root, ledgerPath: join(root, "ledger.ndjson"), asOf: AT,
    scriptBlob: "a".repeat(40), snapshotAsOf: AT, steps: parseRefreshSteps(["routing-review=0", "case-files=0"], false), issues,
    ...(incomplete ? { incompleteSources: incomplete } : {}) });
  return { root, created, closed, pass };
}

test("W1-T18980 criterion 1: a source incomplete on two passes in a row raises one alert and a full read closes it", (t) => {
  const { root, created, closed, pass } = passes(t);
  assert.deepEqual(pass([core]).alerts, {});
  assert.deepEqual(pass([core]).alerts, { sources: "https://example.org/1" });
  pass([core]);
  assert.equal(created.length, 1);
  assert.match(created[0]!, /field trials sources failed on consecutive passes/);
  assert.ok(!created[0]!.includes("2026-03-04"), "the issue is public, so the source and its dates stay in the private row");
  const rows = readFileSync(join(root, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(rows.filter((row) => row.step === "field-trials.refresh").at(-1)!.incompleteSources, [core]);
  assert.deepEqual(pass([]).alerts, {});
  assert.deepEqual(closed, ["https://example.org/1"]);
});

test("W1-T18980 criterion 2: one partial pass or two different sources raise nothing", (t) => {
  const { created, closed, pass } = passes(t);
  for (const incomplete of [[core], [], [core], [{ ...core, source: "site" }], undefined, [core]]) assert.deepEqual(pass(incomplete).alerts, {});
  assert.deepEqual([created, closed], [[], []]);
});

test("W1-T18980 criterion 3: only a ledger this host holds and could not read to its end is incomplete", () => {
  const whole: SourceLedgerCoverage = { state: "observed", reason: null, unreadSources: 0, newestTs: "2026-03-01T00:00:00.000Z" };
  const of = (label: string, ledger?: SourceLedgerCoverage) => ({ label, repo: `craigoley/${label}`, ...(ledger ? { ledger } : {}) });
  assert.deepEqual(incompleteSources([of("quiet", whole), of("old-snapshot"),
    of("absent", { ...whole, state: "unavailable", reason: LEDGER_NOT_PROVIDED_REASON, newestTs: null }),
    of("failed", { ...whole, state: "unavailable", reason: "ledger-read-failed", newestTs: null }),
    of("core", { state: "observed-partial", reason: core.reason, unreadSources: 1, unreadArchives: ["ledger.ndjson"], newestTs: core.completeThrough })]),
  [{ source: "failed", reason: "ledger-read-failed", completeThrough: null }, core]);
});
