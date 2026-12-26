import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { FIXLANE_REPORT_FILE, FIXLANE_REPORT_STEP, fixLaneGardenSpec, type InterventionRead } from "#src/lib/fix-lane-gardener.js";
import { briefCause, reasonClass } from "#src/lib/flow-remedy-gardener.js";
import { runGardenerOverseer } from "#src/lib/gardener-overseer.js";

// W1-T18793: a refusal class is the whole refusal text, and each pass wrote it into the ladder, the prices and a report row. One
// fix-lane.scorecard row reached 4.8 MB on the host, 2026-12-24, and every reader of the ledger pays for it.

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 24, 12);
type Row = Record<string, unknown>;
const iso = (hours: number): string => new Date(NOW + hours * HOUR).toISOString();
/** Two refusals with one first line: only the text after it tells them apart. */
const refusal = (what: string): string => `the change touches lines it may not touch ${"in this file ".repeat(20)}\n${`${what} line\n`.repeat(400)}end`;
const classOf = (what: string): string => `commit-refused:${reasonClass(refusal(what))}`;
const REASON = `the pull request read failed: ${"upstream said no; ".repeat(200)}`;

function pass(t: { after: (fn: () => void) => void }, interventions: InterventionRead) {
  const root = mkdtempSync(join(tmpdir(), "rmd-brief-cause-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = ["alpha", "beta"].flatMap((what, i) => [
    { step: "fix.commit_refused", pr_url: `https://github.com/acme/remudero/pull/${10 + i}`, ts: iso(-10 + i), reason: refusal(what) },
    { step: "sweep.disposed", pr_number: 10 + i, ts: iso(-7 + i), blocker: "awaiting-ci", reason: "ci", blocker_owner: "ci", head_sha: `head${i}` },
  ]);
  const logs: Row[] = [];
  const spec = fixLaneGardenSpec({ repoRoot: root, stateDir: root, clock: fixedClock(NOW), log: (step, fields) => void logs.push({ step, ...fields }),
    openWorkspace: () => { throw new Error("no filing is requested"); } }, {
    owner: "acme", repo: "remudero", mintTaskId: () => "W1-T9101", ledgerRecords: () => records, planState: () => ({ tasks: [] }), prOutcomes: () => new Map(),
    interventions: () => interventions, ownerSearch: { filesContaining: () => [{ file: "src/lib/sweep.ts", hits: 1 }], fileExists: () => true } });
  const inventory = spec.inventory();
  const scorecard = spec.scorecard(inventory, { actions: [], acting: [] }) as Row;
  return { spec, inventory, scorecard, reports: logs.filter((r) => r.step === FIXLANE_REPORT_STEP), markdown: readFileSync(join(root, FIXLANE_REPORT_FILE), "utf8") };
}

test("W1-T18793 criterion 1: a pass's rows name each class briefly, one name per class, and give the unread reason whole once", (t) => {
  const { scorecard, reports } = pass(t, { ok: false, reason: REASON });
  const names = reports.filter((r) => r.class !== null).map((r) => String(r.class));
  assert.equal(names.length, 2);
  assert.equal(new Set(names).size, 2, "two refusals that share their first line keep two names");
  assert.ok(names.every((name) => name.length <= 160 && name.startsWith("commit-refused:the change touches") && !name.includes("\n")), names.join("\n"));
  assert.deepEqual((scorecard.priced as Row[]).map((p) => p.key).sort(), [...names].sort(), "the scorecard and the report agree on the names");
  assert.deepEqual((scorecard.ladder as Row[]).map((l) => l.cause).sort(), [...names].sort());
  assert.equal(reports.filter((r) => r.interventions_unknown === REASON).length, 1);
  assert.ok(reports.filter((r) => r.class !== null).every((r) => r.interventions === null && String(r.interventions_unknown).length <= 160));
});

test("W1-T18793 criterion 2: the garden's own report and the origin it files under keep the whole class", (t) => {
  const { inventory, markdown, scorecard } = pass(t, { ok: true, interventions: [] });
  for (const what of ["alpha", "beta"]) assert.ok(markdown.includes(classOf(what)), what);
  assert.deepEqual(inventory.priced.map((p) => p.key).sort(), ["alpha", "beta"].map(classOf).sort());
  assert.equal((scorecard.next as Row).origin, `fix-lane:${inventory.priced[0]!.key}`);
  assert.equal(briefCause("undisposed:none"), "undisposed:none", "a short name is unchanged");
  assert.equal(briefCause(briefCause(classOf("alpha"))), briefCause(classOf("alpha")), "a brief name is unchanged");
});

test("W1-T18793 criterion 3: the overseer knows a class across the change from whole names to brief ones", (t) => {
  const cause = classOf("alpha");
  const rows = [2, 3, 4].map((hours, i): Row => {
    const name = i === 0 ? cause : briefCause(cause);
    return { step: "fix-lane.scorecard", ts: iso(i - 3), causes: 1, total_pr_hours: hours, actions: 0, acting: [], ladder: [{ cause: name, state: "draft", rung: 1 }], priced: [{ key: name, hours }] };
  });
  const run = (stalledEscalated: Record<string, string> | undefined) => {
    const dir = mkdtempSync(join(tmpdir(), "rmd-brief-cause-overseer-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const logs: Row[] = [];
    const deps = { stateDir: dir, clock: fixedClock(NOW), readRows: () => rows, stateMtime: () => undefined, registeredGardenNames: () => [],
      log: (step: string, extra?: Row) => void logs.push({ step, ...extra }), escalate: () => "https://github.com/o/r/issues/1" };
    if (stalledEscalated !== undefined) writeFileSync(join(dir, "gardener-overseer.json"), JSON.stringify({ episodes: {}, prs: {}, verdicts: [], churnEscalated: {}, stalledEscalated }));
    runGardenerOverseer(deps);
    return logs.filter((r) => r.step === "gardener_overseer.stalled_cause");
  };
  const found = run(undefined);
  assert.deepEqual(found.map((r) => [r.cause, r.costs]), [[briefCause(cause), [2, 3, 4]]], "one growing class, not a new one");
  assert.deepEqual(run({ [JSON.stringify(["fix-lane", cause])]: iso(-30) }), [], "a class escalated under its whole name is not raised again");
});
