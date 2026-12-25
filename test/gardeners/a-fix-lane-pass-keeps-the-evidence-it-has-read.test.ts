import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { defectEventsOf, FIX_LANE_EVIDENCE_FILE, readFixLaneEvidence } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { ghShim, type GhShim } from "#test/helpers/gh-shim.js";

const NOW = Date.UTC(2026, 11, 25, 12);
const FILE = "src/lib/reader.ts";
const SOURCE = `import { rmSync } from "node:fs";
export function clean(value: string): string {
  try {
    rmSync(value);
  } catch (error) {
    return "failed";
  }
  return value;
}
`;
const SECRET = "ghs_thisLooksLikeAToken";
const LOG = `2026-12-25T10:00:00.1Z token ${SECRET}
2026-12-25T10:00:00.2Z diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests
2026-12-25T10:00:00.3Z   - ${FILE}:6 ${SECRET}
`;
const head = (n: number) => String(n).repeat(40);
const rowsOf = (...heads: string[]): LedgerRecord[] => heads.map((h, i) => ({
  step: "fix.dispatch", pr_number: 10 + i, round_id: `r${i}`, ts: fixedClock(NOW - (heads.length - i) * 3_600_000).iso(), head_sha: h,
  ci_failures: [{ check: "coverage-ratchet", signature: "diff-coverage: BLOCKED" }],
}));
const checksOf = (h: string) => `commits/${h}/check-runs`;
const checks = (h: string, conclusion: string | null = "failure") => JSON.stringify([{ check_runs: [
  { id: 1, name: "coverage-ratchet", conclusion: "failure", details_url: `https://github.com/acme/remudero/actions/runs/1/job/${h[0]}` },
  { id: 2, name: "diff-coverage", conclusion, app: { slug: "github-actions" } },
] }]);

function answering(t: TestContext, heads: readonly string[]): GhShim {
  const shim = ghShim([
    ...heads.map(h => ({ when: checksOf(h), stdout: checks(h, "success") })),
    { when: "actions/jobs/", stdout: LOG },
    { when: `contents/${FILE}`, stdout: JSON.stringify({ encoding: "base64", content: Buffer.from(SOURCE).toString("base64") }) },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const env = { PATH: `${shim.dir}:${process.env.PATH}`, RMD_GH_CACHE_HOME: join(shim.dir, "cache"), RMD_GH_SHARED_READ_GAP_MS: "0" };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  return shim;
}

type Logged = Array<[string, Record<string, unknown> | undefined]>;
const pass = async (shim: GhShim, rows: LedgerRecord[], logged: Logged = []) => {
  const before = shim.calls().length;
  const evidence = await readFixLaneEvidence({ owner: "acme", repo: "remudero" }, rows, (step, extra) => logged.push([step, extra]), shim.dir);
  const unseamed = defectEventsOf(rows, NOW, evidence).filter(e => e.key === "coverage-unseamed-catch").length;
  return { unseamed, calls: shim.calls().slice(before) };
};
const keptText = (shim: GhShim) => readFileSync(join(shim.dir, FIX_LANE_EVIDENCE_FILE), "utf8");

test("W1-T18831 criterion 1: one failed GitHub read leaves only its own head unknown", async t => {
  const heads = [head(1), head(2), head(3)], shim = answering(t, heads), logged: Logged = [];
  shim.addRoute({ when: checksOf(head(2)), stderr: "stopped by SIGTERM at its 60000ms loop-available budget", exit: 1 });
  const { unseamed, calls } = await pass(shim, rowsOf(...heads), logged);
  assert.equal(unseamed, 2, "the heads before and after it are still priced");
  assert.equal(calls.filter(c => c.includes(checksOf(head(2)))).length, 2, "a failed read is asked once more");
  assert.deepEqual(logged.map(([step, extra]) => [step, extra?.head_sha]), [["fix-lane.evidence_unreadable", head(2)]]);
  assert.match(String(logged[0]![1]!.reason), /loop-available budget/);

  // An outage of the job logs alone counts as one too.
  const logless = answering(t, heads);
  logless.addRoute({ when: "actions/jobs/", stderr: "gh: Bad Gateway (HTTP 502)", exit: 1 });
  await assert.rejects(() => pass(logless, rowsOf(...heads)), /HTTP 502/);
  assert.equal(logless.calls().some(c => c.includes(checksOf(head(3)))), false, "the second unanswered head in a row ends the pass");

  // An answer on the second ask is an answer, and a source file that is gone is not asked twice.
  const other = answering(t, [head(4)]);
  other.addRoute({ when: `contents/${FILE}`, stderr: "gh: Not Found (HTTP 404)", exit: 1 });
  const gone = await pass(other, rowsOf(head(4)));
  assert.deepEqual([gone.unseamed, gone.calls.filter(c => c.includes("contents/")).length], [0, 1]);
});

test("W1-T18831 criterion 2: a finished head is never read from GitHub again, also after a pass that ended early", async t => {
  const heads = [head(1), head(2), head(3), head(4)], shim = answering(t, heads), rows = rowsOf(...heads);
  for (const h of [head(3), head(4)]) shim.addRoute({ when: checksOf(h), stderr: "connection refused", exit: 1 });
  await assert.rejects(() => pass(shim, rows), /connection refused/, "two unanswered heads in a row end the pass");

  for (const h of [head(3), head(4)]) shim.addRoute({ when: checksOf(h), stdout: checks(h, "success") });
  const second = await pass(shim, rows);
  assert.equal(second.unseamed, 4);
  assert.equal(second.calls.some(c => c.includes(head(1)) || c.includes(head(2))), false, "the heads read before the end are kept");
  const third = await pass(shim, rows);
  assert.deepEqual([third.unseamed, third.calls], [4, []]);

  // A torn file is a cache lost, not a failed pass.
  writeFileSync(join(shim.dir, FIX_LANE_EVIDENCE_FILE), "{");
  assert.equal((await pass(shim, rows)).unseamed, 4);

  // Checks that passed when run again leave no failed job to name, and that is a finished answer too.
  const rerun = answering(t, [head(6)]);
  rerun.addRoute({ when: checksOf(head(6)), stdout: checks(head(6), "success").replace('"failure"', '"success"') });
  assert.equal((await pass(rerun, rowsOf(head(6)))).calls.length, 1);
  assert.deepEqual((await pass(rerun, rowsOf(head(6)))).calls, []);
});

test("W1-T18831 criterion 3: what is kept names finished jobs, holds no log text, and leaves with its ledger rows", async t => {
  const shim = answering(t, [head(1), head(2)]);
  shim.addRoute({ when: checksOf(head(2)), stdout: checks(head(2), null) });
  await pass(shim, rowsOf(head(1), head(2)));
  const kept = JSON.parse(keptText(shim)) as { logs: Record<string, unknown>; seams: Record<string, unknown> };
  assert.deepEqual(kept.logs, { [head(1)]: { jobs: ["1"],
    lines: `diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests\n  - ${FILE}:6` } }, "a head with a check still running is not kept");
  assert.equal(keptText(shim).includes(SECRET), false);
  assert.equal((await pass(shim, rowsOf(head(1), head(2)))).calls.some(c => c.includes(checksOf(head(2)))), true);

  await pass(shim, rowsOf(head(2)));
  assert.equal(keptText(shim).includes(head(1)), false);
});

test("W1-T18831 criterion 4: an unread head is never kept as clean and is asked again in the next pass", async t => {
  const heads = [head(1), head(2)], shim = answering(t, heads), rows = rowsOf(...heads);
  shim.addRoute({ when: `contents/${FILE}?ref=${head(2)}`, stderr: "HTTP 502", exit: 1 });
  assert.equal((await pass(shim, rows)).unseamed, 1);
  const kept = JSON.parse(keptText(shim)) as { seams: Record<string, unknown> };
  assert.equal(kept.seams[head(2)], undefined);
  shim.addRoute({ when: `contents/${FILE}?ref=${head(2)}`, stdout: JSON.stringify({ encoding: "base64", content: Buffer.from(SOURCE).toString("base64") }) });
  assert.equal((await pass(shim, rows)).unseamed, 2);

  // With nothing read at all there is no evidence to price, so the pass ends as it did.
  const silent = answering(t, [head(5)]);
  silent.addRoute({ when: checksOf(head(5)), stderr: "connection refused", exit: 1 });
  await assert.rejects(() => pass(silent, rowsOf(head(5))), /connection refused/);
  assert.equal(existsSync(join(silent.dir, FIX_LANE_EVIDENCE_FILE)), false);
});
