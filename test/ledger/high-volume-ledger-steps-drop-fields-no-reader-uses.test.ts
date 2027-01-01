import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseSync } from "@swc/core";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { LedgerRecord } from "#src/lib/ledger.js";
import { buildFieldTrialsFlowSnapshot, projectFlowRow, readFieldTrialsLedger } from "#src/lib/field-trials-flow.js";
import { parseGithubStore } from "#src/lib/field-trials-github.js";
import { runGardenAsync } from "#src/lib/gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import type { RemedyEffect } from "#src/lib/ci-friction-remedy.js";
import { FIX_LANE_LADDER, fixLaneGardenSpec, fixLaneInventoryOf } from "#src/lib/fix-lane-gardener.js";
import { briefCause, ladderOf, readLadderRecords } from "#src/lib/flow-remedy-gardener.js";
import { overseerRowCut, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { gardenRowIsFinding } from "#src/lib/garden-registry.js";

// W1-T16509: a `fix-lane.scorecard` row was 51 KB on the host on 2026-12-31 and 28 KB of it was its ladder: one line for each of
// 172 causes, each with the rung, the origin and the whole effect of its remedy. The readers of the row are
//   - the gardener overseer: a ladder line's cause, key, state, minutes and hours (its PRICE_LINE_FIELDS), the prices, the counts,
//     `results`, and the pass's flags;
//   - the record of a refused cause (W1-T20379): a ladder line's `reason`;
//   - the fix-lane garden's receipt read: `pr_url` and `next.origin`;
//   - the registry's finding test and the field-trials flow: `pr_url` and the flags.
// No reader reads a line's rung, origin or effect. The garden's own report is written from the inventory, not the row.
// The other four steps of the task (`spawn.routed`, `github.delivery`, `daemon.loop_stall_profile`, `measurement_cadence.ran`) hold
// no field that no reader reads: their summary rows are pinned field by field by the tests of the changes that made them.

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 31, 12);
type Row = Record<string, unknown>;
const iso = (hours: number): string => new Date(NOW + hours * HOUR).toISOString();
const CAUSE = "commit-refused:the change touches lines it may not touch";
const EFFECT = { verdict: "unmeasurable", before: { k: 0, n: 369.3 }, after: { k: 64.4, n: 406.1 }, windowDays: 14, z: 0,
  reason: "no-before-evidence: no PR-hour in the 14-day window before the merge, so no fall can be measured" } as unknown as RemedyEffect;

function pass(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t16509-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = ["alpha", "beta"].flatMap((what, i) => [
    { step: "fix.commit_refused", pr_url: `https://github.com/acme/remudero/pull/${10 + i}`, ts: iso(-10 + i), reason: `${CAUSE} ${what}` },
    { step: "sweep.disposed", pr_number: 10 + i, ts: iso(-7 + i), blocker: "awaiting-ci", reason: "ci", blocker_owner: "ci", head_sha: `head${i}` },
  ]);
  const spec = fixLaneGardenSpec({ repoRoot: root, stateDir: root, clock: fixedClock(NOW), log: () => undefined,
    openWorkspace: () => { throw new Error("no filing is requested"); } }, {
    owner: "acme", repo: "remudero", mintTaskId: () => "W1-T9101", ledgerRecords: () => records, planState: () => ({ tasks: [] }), prOutcomes: () => new Map(),
    interventions: () => ({ ok: true, interventions: [] }), ownerSearch: { filesContaining: () => [{ file: "src/lib/sweep.ts", hits: 1 }], fileExists: () => true } });
  const inventory = spec.inventory();
  // Every line of the ladder carries the rung, origin and effect that the lane writes for a remedy in flight.
  const ladder = [
    { cause: CAUSE, state: "escalated", rung: 1, origin: `fix-lane:${CAUSE}`, reason: "a remedy was filed and is measured", effect: EFFECT },
    { cause: "hand-repair:code of its own", state: "retired", rung: 2, origin: "fix-lane:hand-repair:code of its own#r2", reason: "retired by hand" },
    ...inventory.ladder,
  ];
  return { root, records, spec, inventory: { ...inventory, ladder }, ladder };
}

/** The row a pass writes: the garden's own fields beside the scorecard (gardener.ts). */
const rowOf = (card: Row, prUrl: string | null = null): Row => ({ step: "fix-lane.scorecard", ts: iso(0), ...card, acting: [], actions: 0, pr_url: prUrl });

test("W1-T16509 every field a reader of a trimmed step reads is still written", (t) => {
  const { spec, inventory, ladder } = pass(t);
  const card = spec.scorecard(inventory, { actions: [], acting: [] });
  const written = rowOf(card, "https://github.com/acme/remudero/pull/900");
  // What the row would hold before the change: the same ladder, every field of every line.
  const before = rowOf({ ...card, ladder: ladder.map((line) => ({ ...line, cause: briefCause(line.cause) })) }, "https://github.com/acme/remudero/pull/900");

  // The overseer reads the row through its own cut: the cut of the written row is the cut of the whole one, line for line.
  assert.deepEqual(overseerRowCut()(written), overseerRowCut()(before));
  // ...and it reads all of that from a row that is smaller than the whole one: what the change drops, no reader had taken.
  assert.ok(JSON.stringify(written).length < JSON.stringify(before).length, "the written row is smaller than the whole one");
  assert.ok(JSON.stringify(written.ladder).length < JSON.stringify(before.ladder).length, "the ladder is where it shrinks");
  const lines = (written.ladder as Row[]);
  assert.equal(lines.length, ladder.length, "no line of the ladder is dropped");
  assert.deepEqual(lines.map((line) => [line.cause, line.state, line.reason]), ladder.map((line) => [briefCause(line.cause), line.state, line.reason]));

  // The receipt read of the garden and the counts the overseer reads keep every value they had.
  assert.equal(written.pr_url, "https://github.com/acme/remudero/pull/900");
  assert.equal((written.next as Row).origin, `fix-lane:${inventory.priced[0]!.key}`);
  assert.equal(written.causes, inventory.priced.length);
  assert.equal(written.total_pr_hours, inventory.priced.reduce((sum, p) => sum + p.hours, 0));
  assert.deepEqual((written.priced as Row[]).map((p) => [p.key, p.hours]), inventory.priced.map((p) => [briefCause(p.key), p.hours]));
  assert.equal(gardenRowIsFinding("fix-lane.scorecard", written), true);
  assert.equal(gardenRowIsFinding("fix-lane.scorecard", rowOf(card)), false);
});

test("W1-T16509 trimmed steps drop only fields no reader reads (or none)", (t) => {
  const { spec, inventory } = pass(t);
  const card = spec.scorecard(inventory, { actions: [], acting: [] });
  const lines = card.ladder as Row[];
  assert.ok(lines.length >= 2);
  // A line names its cause and state, and a price or a reason when it has one: nothing a reader does not read is left on it.
  const READ = new Set(["cause", "key", "state", "minutes", "hours", "reason"]);
  for (const line of lines) {
    assert.deepEqual(Object.keys(line).filter((field) => !READ.has(field)), [], JSON.stringify(line));
    assert.equal(typeof line.cause, "string");
    assert.equal(typeof line.state, "string");
  }
  for (const gone of ["rung", "origin", "effect"]) assert.ok(lines.every((line) => !(gone in line)), gone);
  // The row is smaller for it, and no other field of the scorecard is touched.
  assert.ok(JSON.stringify(lines).length < JSON.stringify(inventory.ladder).length);
  assert.deepEqual(Object.keys(card).filter((field) => field !== "ladder").sort(),
    ["causes", "next", "priced", "total_pr_hours", ...("results" in card ? ["results"] : [])].sort());
});

// @census-reads: src/
// @source-text-subject: the census subjects are production scorecard selectors, not implementation phrases.
function scorecardReaders(source: string): string[] {
  const readers = new Set<string>();
  function visit(value: unknown, scope = "(module)"): void {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const child of value) visit(child, scope); return; }
    const node = value as { type?: string; identifier?: { value: string }; property?: { value?: string };
      object?: { value?: string }; id?: { value?: string }; init?: { type?: string }; value?: string; raw?: string };
    if (node.type === "FunctionDeclaration") scope = node.identifier!.value;
    if (node.type === "VariableDeclarator" && ["ArrowFunctionExpression", "FunctionExpression"].includes(node.init?.type ?? "")) scope = node.id!.value!;
    if ((node.type === "StringLiteral" && ["fix-lane.scorecard", ".scorecard"].includes(node.value!)) ||
        (node.type === "TemplateElement" && node.raw === ".scorecard") ||
        (node.type === "MemberExpression" && (node.property?.value === "receiptStep" ||
          (node.property?.value === "ladder" && ["row", "card", "scorecard"].includes(node.object?.value ?? ""))))) readers.add(scope);
    for (const child of Object.values(value)) visit(child, scope);
  }
  visit(parseSync(source, { syntax: "typescript" }));
  return [...readers].sort();
}

// W1-T16509 expanded census exercises flow-remedy and gardener row readers
test("W1-T20661 criterion 1: every production scorecard reader exercises the compact row", async (t) => {
  const { root, records, spec, inventory } = pass(t);
  const card = spec.scorecard(inventory, { actions: [], acting: [] });
  const lineReads = new Set<string>();
  const omittedReads = new Set<string>();
  const kept = new Set(["cause", "key", "state", "minutes", "hours", "reason"]);
  const row = rowOf({ ...card, ladder: (card.ladder as Row[]).map(sourceLine => new Proxy(sourceLine, {
    get(target, field, receiver) {
      if (typeof field === "string" && field !== "toJSON") {
        if (!kept.has(field)) omittedReads.add(field);
        assert.ok(kept.has(field), `a scorecard consumer reads omitted ladder field ${field}`);
        lineReads.add(field);
      }
      return Reflect.get(target, field, receiver) as unknown;
    },
    has(target, field) {
      if (typeof field === "string") {
        if (!kept.has(field)) omittedReads.add(field);
        assert.ok(kept.has(field), `a scorecard consumer probes omitted ladder field ${field}`);
      }
      return Reflect.has(target, field);
    },
  })) }, "https://github.com/acme/remudero/pull/900");
  assert.ok((row.ladder as Row[]).length > 0);
  const receipt = row as LedgerRecord;
  const origin = (row.next as Row).origin;
  assert.equal(typeof origin, "string", "the production scorecard supplies the receipt origin");
  const exercised = new Map<string, string[]>();
  async function exercise(file: string, readers: string[], run: () => void | Promise<void>) {
    await run();
    exercised.set(`src/lib/${file}.ts`, readers.sort());
  }

  await exercise("flow-remedy-gardener", ["readLadderRecords", "ladderOf"], () => {
    // The rotation seam returns the same object, so cutting a receipt cannot evade the proxy by parsing JSON first.
    writeFileSync(join(root, "ledger.2026-12-30.ndjson"), "");
    const read = readLadderRecords(root, FIX_LANE_LADDER, [], () => ({ rows: [row], torn: 0, tornLines: [] }));
    assert.equal(read.length, 1);
    assert.equal((read[0]!.next as Row).origin, origin);
    const inv = ladderOf(FIX_LANE_LADDER, inventory.episodes, [receipt], [], NOW);
    assert.equal(inv.ladder.find(line => `fix-lane:${line.cause}` === origin)?.state, "in_progress");
  });
  await exercise("fix-lane-gardener", ["(module)", "fixLaneInventoryOf", "fixLaneScorecardRow"], () => {
    const inv = fixLaneInventoryOf([...records, receipt], [], new Map(), { ok: true, interventions: [] }, NOW, {}, { days: {}, commits: {} });
    assert.equal(inv.ladder.find(line => `fix-lane:${line.cause}` === origin)?.state, "in_progress");
  });
  await exercise("garden-registry", ["gardenRowIsFinding"], () => {
    assert.equal(gardenRowIsFinding("fix-lane.scorecard", row), true);
    assert.equal(gardenRowIsFinding("fix-lane.scorecard", { ...row, pr_url: null }), false);
  });
  await exercise("gardener-overseer", ["stalledCause", "ladderReading", "runGardenerOverseer"], () => {
    const cut = overseerRowCut()(row);
    assert.equal((cut.ladder as Row[])[0]!.cause, (row.ladder as Row[])[0]!.cause);
    const observed = runGardenerOverseer({ stateDir: root, clock: fixedClock(NOW), log: () => undefined,
      registeredGardenNames: () => ["fix-lane"], readRows: () => [-2, -1, 0].map(hours => ({ ...row, ts: iso(hours), pr_url: null })) });
    assert.equal(observed.ran, true);
    assert.ok(observed.gardeners.includes("fix-lane"));
  });
  await exercise("gardener", ["gardenPassBody"], async () => {
    const logged: Row[] = [];
    const result = await runGardenAsync({ ...spec, cheapFingerprint: () => "compact-reader-census", inventory: () => inventory, inventoryAsync: async () => inventory,
      candidates: () => [], scorecard: () => row }, {
      repoRoot: root, stateDir: root, clock: fixedClock(NOW), seed: 1,
      openWorkspace: () => { throw new Error("no filing is requested"); },
      log: (step, extra) => { if (step === "fix-lane.scorecard") logged.push(extra!); },
    });
    assert.equal(result.ran, true);
    assert.equal(result.scorecard, row);
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.ladder, row.ladder, "the runner forwards the guarded compact lines");
  });
  await exercise("field-trials-flow", ["flowRelevant", "learningUnits"], async () => {
    const projected = projectFlowRow(row, "compact-scorecard");
    assert.equal(projected.prNumber, 900);
    writeFileSync(join(root, "ledger.ndjson"), JSON.stringify(row) + "\n");
    // JSON transport normally removes proxies; reattach the same guarded lines at the parser boundary.
    const parse = JSON.parse;
    let guardedRows = 0;
    const guardedParse = t.mock.method(JSON, "parse", (...args: Parameters<typeof JSON.parse>) => {
      const parsed = parse(...args) as Row | null;
      if (parsed?.step === "fix-lane.scorecard") { guardedRows++; return { ...parsed, ladder: row.ladder }; }
      return parsed;
    });
    let ledger: Awaited<ReturnType<typeof readFieldTrialsLedger>>;
    try { ledger = await readFieldTrialsLedger(root, NOW, new Set()); }
    finally { guardedParse.mock.restore(); }
    assert.ok(guardedRows > 0, "the flow reader receives proxied lines after JSON transport");
    assert.equal(ledger.rows.length, 1, "flowRelevant admits the compact scorecard");
    const snapshot = buildFieldTrialsFlowSnapshot({ asOf: iso(0), sources: [{ label: "test", repo: "acme/remudero", ledger: { ...ledger, rows: [projected] } }],
      github: parseGithubStore(null) });
    assert.equal(Object.values(snapshot.families.learning).reduce((n, partition) => n + partition.cells.proposals, 0), 1);
  });
  assert.deepEqual([...omittedReads], [], "even a caught read of an omitted field must fail");
  assert.deepEqual([...lineReads].sort(), ["cause", "hours", "key", "minutes", "reason", "state"].sort());

  // These selectors belong to other receipt kinds, not fix-lane readers. Keep their identities explicit too.
  const expected = new Map([...exercised,
    ["src/lib/redesign-gardener.ts", ["(module)"]], // REDESIGN_NAME produces redesign.scorecard.
    ["src/lib/reviewer-duration-tail.ts", ["recentReviewerCalls"]], // review.recorded, supplied by the review command.
  ]);
  const discovered = new Map<string, string[]>();
  function census(dir: string): void {
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) census(path);
      else if (entry.name.endsWith(".ts")) {
        const source = readFileSync(join(REPO_ROOT, path), "utf8");
        if (!/scorecard|receiptStep|ladder/.test(source)) continue;
        const readers = scorecardReaders(source);
        if (readers.length > 0) discovered.set(path, readers);
      }
    }
  }
  census("src");
  assert.deepEqual(discovered, expected, "every production scorecard reader must have an exercising census entry");
});
