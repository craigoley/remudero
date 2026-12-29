import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AFTER_CHECK_STATE_FILE, AFTER_CHECK_VERDICT_STEP, afterCheckDueMs, afterCheckPass, outsideCauses, type OutsideCause } from "#src/lib/after-check.js";
import type { CiFrictionRemedyTask, RemedyRound } from "#src/lib/ci-friction-remedy.js";
import { fixedClock } from "#src/lib/clock.js";
import { flowGardenSpec, ladderResults } from "#src/lib/flow-remedy-gardener.js";
import { ciFrictionEffectReading } from "#src/lib/gardener-overseer.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const MERGED = Date.parse("2026-12-10T00:00:00Z");
const iso = (ms: number): string => fixedClock(ms).iso();
/** Three hours, three days after the merge, in which something else broke the step. */
const BURST = { from: MERGED + 3 * DAY, to: MERGED + 3 * DAY + 3 * HOUR };
const span = (affects: string, id = "W1-T2", { from, to } = BURST): OutsideCause => ({ id, affects, fromMs: from, toMs: to });
type Row = Record<string, unknown>;

const spread = (step: string, from: number, length: number, n: number): Row[] => Array.from({ length: n }, (_, i) => ({ ts: iso(from + Math.floor(((i + 0.5) * length) / n)), step }));
const week = (step: string, before: number, after: number): Row[] => [...spread(step, MERGED - 7 * DAY, 7 * DAY, before), ...spread(step, MERGED + 12 * HOUR, 7 * DAY, after)];

/** The scout's fix ended a step of 20 rows a week; then a burst of 59 rows came from elsewhere. */
async function judge(t: TestContext, records: Record<string, Partial<Task>>) {
  const ledger = [...week("build.failed", 20, 0), ...spread("build.failed", BURST.from, BURST.to - BURST.from, 59),
    ...Array.from({ length: 24 }, (_, i) => week(`other.step_${i}`, 20, 20)).flat()].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const { dir } = writeLedger(ledger, { scope: t, rotations: [] });
  const written: Row[] = [];
  const all = { "W1-T1": { after_check: { step: "build.failed" } }, ...records } as Record<string, Partial<Task>>;
  await afterCheckPass({ stateDir: dir, clock: fixedClock(afterCheckDueMs(MERGED)), credited: () => new Set(["W1-T1"]),
    tasks: async () => Object.entries(all).map(([id, task]) => ({ id, ...task }) as Task),
    mergeLog: async () => `\x1e${iso(MERGED)}\nfix: a thing\n\nRemudero-Task: W1-T1\n\x1d\n\nsrc/lib/a.ts\n`,
    record: (step, fields) => void written.push({ step, ...fields }), handoff: () => { throw new Error("nothing here is handed over"); } }).run();
  const verdict = written.find((r) => r.step === AFTER_CHECK_VERDICT_STEP)!;
  return { dir, verdict };
}
const cause = (affects: string, from = BURST.from, to = BURST.to): Partial<Task> => ({ outside_cause: { affects, from: iso(from), to: iso(to) } });

test("W1-T19792 criterion 1: a fix is not blamed for rows in hours with a known outside cause", async (t) => {
  const blamed = await judge(t, {});
  assert.deepEqual([blamed.verdict.verdict, blamed.verdict.after], ["did_not_fall", 59]);
  const { verdict } = await judge(t, { "W1-T2": cause("build.failed") });
  assert.deepEqual([verdict.verdict, verdict.before, verdict.after, verdict.left_out_for], ["fell", 20, 0, ["W1-T2"]]);
  const byOrigin = await judge(t, { "W1-T2": cause("scout:build.failed") });
  assert.deepEqual([byOrigin.verdict.verdict, byOrigin.verdict.after], ["fell", 0], "the origin the scout files under names the step too");
  const elsewhere = await judge(t, { "W1-T2": cause("merge.failed") });
  assert.deepEqual([elsewhere.verdict.verdict, elsewhere.verdict.left_out_for], ["did_not_fall", undefined], "another step's outside cause");
});

test("W1-T19792 criterion 2: a record can't excuse itself, and a span over half of a week leaves the fix unmeasured", async (t) => {
  assert.equal((await judge(t, { "W1-T1": { after_check: { step: "build.failed" }, ...cause("build.failed") } })).verdict.verdict, "did_not_fall");
  const long = (await judge(t, { "W1-T2": cause("build.failed", MERGED + DAY, MERGED + 5 * DAY) })).verdict;
  assert.deepEqual([long.verdict, long.why], ["not_measured", "outside-cause-too-long"]);
});

const NOW = MERGED + 8 * DAY;
const flat = (key: string, before: number, after: number) => [
  { key, start: MERGED - 2 * DAY, end: MERGED - 2 * DAY + before * HOUR },
  { key, start: MERGED + 5 * DAY, end: MERGED + 5 * DAY + after * HOUR }];
const untouched = Array.from({ length: 6 }, (_, i) => flat(`other-${i}`, 10, 10)).flat();
const remedy = { taskId: "W1-T1", key: "own", mergedAt: iso(MERGED) };

test("W1-T19792 criterion 3: the flow and fix-lane ladders leave the same hours out", () => {
  // One charge begins before the burst and ends after it: only the hours inside it are left out. It holds one more hour, priced at its start.
  const charges = [...flat("own", 10, 0), { key: "own", start: BURST.from - HOUR, end: BURST.to + HOUR, hours: 6 }, { key: "own", start: BURST.from, end: BURST.from, hours: 40 }, ...untouched];
  assert.deepEqual(ladderResults(charges, [remedy], NOW).map((r) => [r.after, r.verdict]), [[46, "debit"]]);
  assert.deepEqual(ladderResults(charges, [remedy], NOW, () => [span("x"), span("x", "W1-T3")]).map((r) => [r.after, r.verdict]), [[3, "credit"]]);
  assert.deepEqual(ladderResults(charges, [remedy], NOW, () => [span("x", "W1-T2", { from: MERGED + DAY, to: MERGED + 6 * DAY })]), []);
});

test("W1-T19792 criterion 4: a ladder reads the known outside causes that the daily pass kept", async (t) => {
  const { dir } = await judge(t, { "W1-T2": cause("flow-blocker:own-red:own") });
  assert.deepEqual(outsideCauses(dir), [span("flow-blocker:own-red:own")]);
  assert.deepEqual(outsideCauses(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t19792-`))), []);
  const sweep = (pr: number, at: number, reason: string) => ({ step: "sweep.disposed", ts: iso(at), pr_number: pr, blocker: "own-red", blocker_owner: "fix-lane", reason, disposition: "wait" });
  const held = (pr: number, at: number, reason: string, hours: number) => [sweep(pr, at, reason), sweep(pr, at + hours * HOUR, reason)];
  const rows = () => [...held(1, MERGED - 2 * DAY, "own", 10), ...held(2, BURST.from, "own", 3),
    ...["a", "b", "c", "d", "e"].flatMap((reason, i) => [...held(10 + i, MERGED - 2 * DAY, reason, 10), ...held(20 + i, MERGED + 5 * DAY, reason, 1)])];
  const after = (stateDir: string) => {
    const spec = flowGardenSpec({ stateDir, repoRoot: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("no landing"); } },
      { owner: "acme", repo: "demo", mintTaskId: () => "W1-T9", ledgerRecords: rows, prOutcomes: () => new Map(), ownerSearch: { filesContaining: () => [], fileExists: () => false },
        planState: () => ({ tasks: [{ id: "W1-T1", origin: "flow-blocker:own-red:own", status: "merged", retired: false, files: ["src/a.ts"], mergedAt: iso(MERGED) }] }) });
    return (spec.scorecard(spec.inventory(), { actions: [], acting: [] }).results as Array<Record<string, unknown>>).map((r) => [r.after, r.verdict]);
  };
  assert.deepEqual(after(dir), [[0, "credit"]]);
  const kept = (...affects: string[]) => writeFileSync(join(dir, AFTER_CHECK_STATE_FILE), JSON.stringify({ judged: {}, outside: affects.map((a) => span(a)) }));
  kept("flow-blocker:own-red:own#r2");
  assert.deepEqual(after(dir), [[0, "credit"]], "the origin of a second attempt names the same cause");
  for (const other of [[], ["flow-blocker:own-red:other"], ["fix-lane:own-red:own"]]) {
    kept(...other);
    assert.deepEqual(after(dir), [[3, "debit"]]);
  }
});

test("W1-T19792 criterion 5: a CI friction remedy leaves the same hours out", () => {
  const at = (causeKey: string, from: number, n: number): RemedyRound[] => Array.from({ length: n }, (_, i) => ({ pr: i + 1, causeKey, at: iso(from + i) }));
  const rounds = [...at("own", MERGED - 2 * DAY, 20), ...at("own", BURST.from, 40), ...at("large", MERGED - 2 * DAY, 200), ...at("large", MERGED + 5 * DAY, 200)];
  const task: CiFrictionRemedyTask = { id: "W1-T1", origin: "ci-friction:own", status: "merged", retired: false, files: ["src/a.ts"], mergedAt: iso(MERGED) };
  const url = "https://github.com/acme/demo/pull/1";
  const read = (outside: OutsideCause[]) => ciFrictionEffectReading({ gardener: "ci-friction", url, mergedAt: iso(MERGED) },
    [{ step: "ci-friction.scorecard", pr_url: url, untracked: "own" }], () => task, () => rounds, NOW, () => [task], () => outside)?.verdict;
  assert.equal(read([]), "debit");
  assert.equal(read([span("ci-friction:own")]), "credit");
  assert.equal(read([span("ci-friction:own#r2")]), "credit", "the origin of a second attempt names the same cause");
  assert.equal(read([span("ci-friction:other")]), "debit");
  assert.equal(read([span("ci-friction:own", "W1-T1")]), "debit", "a remedy can't excuse itself");
  assert.equal(read([span("ci-friction:own", "W1-T2", { from: MERGED + DAY, to: NOW })]), undefined);
});

test("W1-T19792 criterion 6: the plan reads an outside cause and refuses one that names no step or no span", () => {
  const load = (field: string) => parseTasksFromYaml(`- id: W1-T1\n  title: a\n  repo: remudero\n  type: implement\n  verify: auto\n  status: queued\n  risk: low\n${field}`, "x.yaml")[0]!.outside_cause;
  const ok = "  outside_cause: {affects: build.failed, from: 2026-12-28T06:00Z, to: 2026-12-28T09:00Z}\n";
  assert.deepEqual(load(ok), { affects: "build.failed", from: "2026-12-28T06:00Z", to: "2026-12-28T09:00Z" });
  assert.equal(load(""), undefined);
  for (const bad of [ok.replace("build.failed", '""'), ok.replace("T09", "T05"), ok.replace("T06:00Z", "T06:00"), ok.replace("}", ", why: x}"), "  outside_cause: yes\n"]) assert.throws(() => load(bad), /outside_cause takes affects/);
});
