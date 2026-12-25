import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

import { ciFrictionRoundRow, ciFrictionRoundsFromLedger, readCiFrictionLedgerRecords } from "#src/lib/ci-friction-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { briefCause } from "#src/lib/flow-remedy-gardener.js";
import { productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";

// W1-T18785: on 2026-12-24 both overseer passes ran out of their heap. Fourteen days of rows were 367 MB of text, nearly all of
// it scorecard detail and cause names that repeat in every pass.

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
type Row = Record<string, unknown>;
const row = (step: string, hoursAgo: number, extra: Row = {}): Row => ({ step, ts: new Date(NOW - hoursAgo * HOUR).toISOString(), run_id: `DAEMON-${hoursAgo}`, ...extra });
const UNREAD = "detail that no pass reads ".repeat(400);
/** A cause named by a whole refusal, as the fix-lane garden writes it. */
const REFUSAL = `commit-refused:${"a refused line of the change\n".repeat(300)}`;

const LEDGER: Row[] = [
  ...[2, 3, 4].flatMap((hours, i) => [
    ...["settled", REFUSAL].map((name) => row("fixlane.report", 9 - i, { class: name, hours: name === "settled" ? 100 : hours, count: 1, interventions_unknown: UNREAD })),
    row("fix-lane.scorecard", 8.5 - i, { causes: 2, total_pr_hours: 100 + hours, next: null, actions: 0, acting: [],
      ladder: [{ cause: "settled", state: "resolved", rung: 1, effect: { reason: UNREAD } }, { cause: REFUSAL, state: "draft", rung: 1, effect: { reason: UNREAD } }],
      priced: [{ key: "settled", hours: 100 }, { key: REFUSAL, hours }] }),
    row("ci-friction.scorecard", 8 - i, { next: null, actions: 0, acting: [], coverage_shards: UNREAD, ladder: [{ cause: "check:growing", state: "draft", rung: 1 }],
      priced: [{ cause: { kind: "check", name: "growing" }, minutes: hours, detail: UNREAD }] }),
  ]),
  row("garden.pass", 7, { name: "scout", exit: 0, host: UNREAD }),
  row("garden.pass", 6, { name: "scout", exit: null, heap_exhausted: true, error: "heap_exhausted: over its cap" }),
  row("scout.scorecard", 5, { pr_url: "https://github.com/o/r/pull/3", acting: ["draft"], actions: 1, survival: UNREAD }),
  row("config.landing_refused", 5, { reason: "refused", detail: UNREAD }),
  row("config.scorecard", 4, { landing_refused: true }),
  row("selector-shadow.report", 4, { live: UNREAD, impact: UNREAD }),
  ...["plan", "flow", "scout"].map((name) => row("plan_pr.preflight_refused", 3, { lane: name, branch: UNREAD, failures: [{ check: "lint", lines: ["[title-length] too long"] }] })),
  row("retro.preflight_failed", 2, { exit_class: "tests", stdout_excerpt: UNREAD }),
];

const HEADS = ["a", "b"].map((c) => c.repeat(40));
const HISTORY: Row[] = [
  row("pr.opened", 60, { run_id: "run-1", pr_url: "https://github.com/o/r/pull/11", body: UNREAD }),
  row("sweep.disposed", 59, { pr_number: 11, head_sha: HEADS[0], red_checks: ["ci / test"], reason: UNREAD, stand_down_reason: UNREAD }),
  row("sweep.disposed", 58, { pr_number: 12, head_sha: HEADS[1], pr_url: "https://github.com/o/r/pull/12", reason: `blocked —ci-gate failed on ${HEADS[1]!.slice(0, 7)}`, stand_down_reason: UNREAD }),
  row("test.flake_retry", 57, { head_sha: HEADS[0], pr_numbers: [11], retry_outcome: "also_failed", titles: ["a title"], log: UNREAD }),
  row("fix.dispatch", 56, { run_id: "run-1", round: 1, mode: "ci-log", head_sha: HEADS[0], elapsed_ms: 600_000, prompt: UNREAD,
    ci_failures: [{ check: "ci / test", signature: "test/a.test.ts", tests: ["t"], excerpt: "it failed" }] }),
  row("fix.dispatch", 55, { run_id: "DAEMON-9", mode: "ci-log", head_sha: HEADS[1], elapsed_ms: 300_000 }),
  row("fix.dispatch", 54, { run_id: "run-1", round: 2, mode: "merge-conflict", head_sha: HEADS[0], elapsed_ms: 60_000, conflicted_files: ["src/a.ts"] }),
  row("fix.commit_refused", 53, { run_id: "run-1", round: 2, head_sha: HEADS[0], reason: "outside its files", files: UNREAD }),
  row("fix.base_refreshed", 52, { run_id: "run-1", matching_base_files: ["src/b.ts"], detail: UNREAD }),
  row("ci-friction.scorecard", 51, { priced: [{ cause: { kind: "check", name: "x" }, minutes: 1, detail: UNREAD }] }),
];
const lines = (rows: readonly Row[]): string => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

/** A state folder whose archive holds the history and, as after a rotation, the first rows of the live file again. */
function stateDir(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-overseer-fields-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  mkdirSync(dir);
  writeFileSync(join(dir, "ledger.2026-12-24T03-30-00-000Z.ndjson.gz"), gzipSync(lines([...HISTORY, ...LEDGER.slice(0, 4)])));
  writeFileSync(join(dir, "ledger.ndjson"), lines(LEDGER));
  return dir;
}
/** The heap in use once everything unreachable is gone. */
function heapAfterGc(): number {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}
const readerOf = (dir: string) => productionGardenerOverseerPorts({ stateDir: dir, repoRoot: dir, owner: "o", repo: "r", clock: fixedClock(NOW), fetch: () => ({}), log: () => {} }).readRows;

test("W1-T18785 criterion 1: a pass holds none of the detail it never reads, and one copy of each cause name", (t) => {
  const rows = readerOf(stateDir(t))();
  assert.equal(rows.length, LEDGER.length + 1, "the control: every row is there once, with the history's own scorecard");
  assert.equal(JSON.stringify(rows).includes(UNREAD), false);
  const named = rows.filter((r) => r.class === REFUSAL).length;
  assert.equal(named, 3, "the refusal's class is still whole");
  assert.deepEqual(Object.keys((rows.find((r) => r.step === "fix-lane.scorecard")!.ladder as Row[])[1]!), ["cause", "state"]);

  // One name, in every place a garden writes it: a report's class, a ladder line, a price's key, and the cause object of CI friction.
  const name = REFUSAL.repeat(12), passes = 30;
  const dir = stateDir(t);
  writeFileSync(join(dir, "ledger.ndjson"), lines(Array.from({ length: passes }, (_, i) => [
    row("fixlane.report", 9 - i / 10, { class: name, hours: i }),
    row("fix-lane.scorecard", 9 - i / 10, { ladder: [{ cause: name, state: "draft" }], priced: [{ key: name, hours: i }] }),
    row("ci-friction.scorecard", 9 - i / 10, { ladder: [], priced: [{ cause: { kind: "check", name }, minutes: i }] }),
  ]).flat()));
  const held = { rows: readerOf(dir)() };
  assert.equal(held.rows.filter((r) => JSON.stringify(r).includes(JSON.stringify(name))).length, 3 * passes, "the control: every row still names it whole");
  const withRows = heapAfterGc();
  held.rows = [];
  const freed = withRows - heapAfterGc();
  assert.ok(freed < 5 * name.length, `${passes} passes name one cause of ${name.length} characters in four places each, and their rows held ${freed} bytes`);
});

test("W1-T18785 criterion 2: the rows cut to those fields give the notices, escalations and scorecard that whole rows give", (t) => {
  const pass = (rows: Row[] | undefined) => {
    const dir = stateDir(t);
    const logs: Row[] = [], escalations: Escalation[] = [];
    const deps = { stateDir: dir, clock: fixedClock(NOW), readRows: rows === undefined ? readerOf(dir) : () => rows, stateMtime: () => undefined, registeredGardenNames: () => ["scout", "flow"],
      log: (step: string, extra?: Row) => void logs.push({ step, ...extra }), escalate: (e: Escalation) => { escalations.push(e); return `https://github.com/o/r/issues/${escalations.length}`; } };
    runGardenerOverseer(deps);
    runGardenerOverseer(deps);
    return { logs, escalations, state: readFileSync(join(dir, "gardener-overseer.json"), "utf8") };
  };
  const cut = pass(undefined), whole = pass([HISTORY.at(-1)!, ...LEDGER]);
  assert.deepEqual(cut, whole);
  const steps = new Set(cut.logs.map((r) => String(r.step).replace("gardener_overseer.", "")));
  for (const step of ["stalled_cause", "noticed", "unobserved", "filing_class_blocked", "scorecard"]) assert.ok(steps.has(step), `the control: ${step} was reached`);
  assert.ok(cut.logs.some((r) => r.cause === briefCause(REFUSAL)), "the control: the long cause itself was found stalled");
});

test("W1-T18785 criterion 3: the CI rounds behind an effect verdict come from cut rows and are the same rounds", (t) => {
  const dir = stateDir(t);
  const held = readCiFrictionLedgerRecords(dir, undefined, undefined, ciFrictionRoundRow), whole = readCiFrictionLedgerRecords(dir);
  assert.equal(JSON.stringify(whole).includes(UNREAD), true, "the control: the whole rows carry the detail");
  assert.equal(JSON.stringify(held).includes(UNREAD), false);
  const rounds = ciFrictionRoundsFromLedger(held);
  assert.deepEqual(rounds, ciFrictionRoundsFromLedger(whole));
  assert.deepEqual(rounds.map((r) => r.cause.kind).sort(), ["check", "check", "fix_refusal", "main_merge"], "the control: each kind of round is priced");
});
