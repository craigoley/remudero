import assert from "node:assert/strict";
import { chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AFTER_CHECK_STATE_FILE, afterCheckPass, afterCheckDigestValue } from "#src/lib/after-check.js";
import { fixedClock } from "#src/lib/clock.js";
import { runDigestCadenceReport } from "#src/lib/digest.js";
import type { Task } from "#src/lib/plan.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = Math.floor(Date.now() / HOUR) * HOUR;
const MERGED = NOW - 20 * DAY;
const iso = (ms: number): string => fixedClock(ms).iso();
type Row = Record<string, unknown>;

/** `before` rows over the week before the merge, and `after` rows over the week that starts 12 hours after it. */
function rows(step: string, before: number, after: number): Row[] {
  const spread = (from: number, n: number): Row[] => Array.from({ length: n }, (_, i) => ({ ts: iso(from + Math.floor(((i + 0.5) * 7 * DAY) / n)), step }));
  return [...spread(MERGED - 7 * DAY, before), ...spread(MERGED + 12 * HOUR, after)];
}
/** The named step stays as common as it was, and so do 24 steps of its size: the fix did not fall. */
const LEDGER_ROWS: Row[] = [...rows("build.refused", 20, 20), ...Array.from({ length: 24 }, (_, i) => rows(`other.step_${i}`, 20, 20)).flat()]
  .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

interface Scenario { dir: string; ledgerPath: string; digest: () => string; line: () => string; written: Row[] }

/** One daily pass over a made-up ledger of one named record and one unnamed one, then the digest over the same directory. */
async function scenario(t: TestContext, opts: { failPass?: boolean } = {}): Promise<Scenario> {
  const ledger = writeLedger(LEDGER_ROWS, { scope: t });
  const written: Row[] = [];
  const tasks = async (): Promise<Task[]> => {
    if (opts.failPass) throw new Error("the catalog could not be read");
    return [{ id: "W1-T1", after_check: { step: "build.refused" } }, { id: "W1-T2" }] as Task[];
  };
  const pass = afterCheckPass({
    stateDir: ledger.dir, clock: fixedClock(NOW), tasks, credited: () => new Set(),
    mergeLog: async () => ["W1-T1", "W1-T2"].map((id) => `\x1e${iso(MERGED)}\nfix: a thing\n\nRemudero-Task: ${id}\n\x1d\n\nsrc/lib/a.ts\n`).join(""),
    record: (step, fields) => void written.push({ step, ...fields }),
    handoff: () => { throw new Error("nothing is handed over"); },
  });
  await pass.run();
  // A fresh weekly marker keeps the weekly section from opening archives and hiding what the line reads.
  writeFileSync(join(ledger.dir, "last-token-waste-report.json"), JSON.stringify({ fires: [new Date().toISOString()] }));
  const digest = (): string => runDigestCadenceReport({
    ledgerPath: ledger.path, sinceIso: iso(NOW - DAY), deps: { channel: { send: () => {} }, ledgerPath: ledger.path, runId: "DIGEST-1", taskId: "DIGEST" },
  }).text;
  const line = (): string => digest().split("\n").find((l) => l.startsWith("[FIGURE] after-checks:")) ?? assert.fail("the digest carries no after-checks line");
  return { dir: ledger.dir, ledgerPath: ledger.path, digest, line, written };
}

test("after-check digest criterion 1: the digest names the share of merged records with a check and each fix that did not fall", async (t) => {
  const { line, written } = await scenario(t);
  assert.equal(written.filter((r) => r.step === "after_check.verdict").map((r) => r.verdict).join(), "did_not_fall");
  const text = line();
  assert.match(text, /^\[FIGURE\] after-checks: 1 of 2 merged records in 30 days name one; did not fall since yesterday: W1-T1/);
  assert.match(text, /\(query: .*after-checks\.json/);
});

test("after-check digest criterion 2: the line is the same after a ledger rotation and opens no archive", async (t) => {
  const { dir, ledgerPath, line } = await scenario(t);
  const before = line();
  assert.match(before, /did not fall since yesterday: W1-T1/);
  // The rotation: every row moves into an archive nobody can open, and the live file holds none of them.
  const archive = join(dir, `ledger.${iso(NOW).replace(/[:.]/g, "-")}.ndjson`);
  writeFileSync(archive, LEDGER_ROWS.map((r) => JSON.stringify(r)).join("\n") + "\n");
  chmodSync(archive, 0o000);
  writeFileSync(ledgerPath, "");
  assert.equal(line(), before);
  assert.equal(afterCheckDigestValue(dir, NOW), before.replace(/^\[FIGURE\] after-checks: /, "").replace(/ {2}\(query: .*$/, ""));
  chmodSync(archive, 0o600);
});

test("after-check digest criterion 3: invariant:report-only, a missing state file or a failed pass is named and never read as zero", async (t) => {
  const failed = await scenario(t, { failPass: true });
  assert.match(failed.line(), /NOT MEASURED - the last after-check pass failed: the catalog could not be read \(not zero\)/);
  assert.doesNotMatch(failed.line(), /\b0 of 0\b/);

  const ok = await scenario(t);
  const statePath = join(ok.dir, AFTER_CHECK_STATE_FILE);
  const stateBefore = readFileSync(statePath, "utf8");
  ok.line();
  assert.equal(readFileSync(statePath, "utf8"), stateBefore, "the digest changes no verdict");
  // The send is the digest's one ledger row; it records no verdict and files no record.
  assert.doesNotMatch(readFileSync(ok.ledgerPath, "utf8"), /after_check\.|"step":"(?:plan|task|escalation)\./, "the digest files nothing");

  // A state file from before this change has no scorecard and no day: its verdict counts nowhere as new, and the gap is named.
  const old = { day: iso(NOW).slice(0, 10), judged: { "W1-T1": { verdict: "did_not_fall", shared_with: [] } } };
  writeFileSync(statePath, JSON.stringify(old));
  assert.match(ok.line(), /NOT MEASURED - after-checks\.json holds no scorecard yet/);
  assert.doesNotMatch(ok.line(), /W1-T1/);
  writeFileSync(statePath, JSON.stringify({ ...old, scorecard: { merged: 2, named: 1, window_days: 30 } }));
  assert.match(ok.line(), /after-checks: 1 of 2 merged records in 30 days name one {2}\(query:/);

  writeFileSync(statePath, "{not json");
  assert.match(ok.line(), /NOT MEASURED - after-checks\.json is unreadable/);
  writeFileSync(statePath, JSON.stringify({ judged: {}, scorecard: { merged: "two" } }));
  assert.match(ok.line(), /NOT MEASURED - the scorecard in after-checks\.json is unreadable/);

  const missing = await scenario(t);
  unlinkSync(join(missing.dir, AFTER_CHECK_STATE_FILE));
  assert.match(missing.line(), /NOT MEASURED - after-checks\.json is missing/);
  assert.doesNotMatch(missing.line(), /\b0 of 0\b/);
});
