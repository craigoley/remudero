// W1-T19742. The daemon keeps the ledger archives' shared step blocks up to date in a worker thread, writes a row for every
// pass, and a file that was wrong or a pass that broke becomes an incident.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { evaluateIncidentInvariants, invariantFindingLedgerLine, type IncidentInvariantRow } from "#src/lib/incident-invariants.js";
import { buildMissedStepBlocks, stepBlocksDirectory, type StepBlocksPass } from "#src/lib/ledger-step-blocks.js";
import { stepBlocksBuilder, stepBlocksPassInWorker } from "#src/lib/ledger-step-blocks-worker.js";
import { postedReviewsOfLastDay } from "#src/lib/review-trial-pairs.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const ARCHIVE = "ledger.2026-12-28T11-00-00-000Z.ndjson.gz";
const review = (n: number) => ({ ts: new Date(NOW - 3_600_000 + n).toISOString(), run_id: `r${n}`, task_id: "T", step: "review.posted", n });

function state(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "step-blocks-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, ARCHIVE), gzipSync([review(1), { ...review(2), step: "other" }, review(3)].map((row) => `${JSON.stringify(row)}\n`).join("")));
  writeFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify(review(4))}\n`);
  return dir;
}
const told = (over: Partial<StepBlocksPass> = {}): StepBlocksPass =>
  ({ built: 0, failed: [], failedAttempts: [], left: 0, different: [], audited: 0, bytes: 0, keptBytes: 0, ...over });

test("W1-T19742: the reviews of the last day come from the step blocks once the daemon has built them", async (t) => {
  const dir = state(t), appended: Record<string, unknown>[] = [];
  const start = stepBlocksBuilder(fixedClock(NOW), (row) => void appended.push(row));
  let pass: Promise<void> | undefined;
  buildMissedStepBlocks((stateDir) => { pass = start(stateDir); });
  t.after(() => buildMissedStepBlocks(undefined));
  const first = await postedReviewsOfLastDay(dir, NOW);
  assert.deepEqual(first.map((row) => row.n), [1, 3, 4]);
  assert.ok(pass, "the miss started a pass");
  await pass;
  assert.deepEqual(readdirSync(stepBlocksDirectory(dir)), [`${ARCHIVE}.steps`]);
  const [{ keptBytes, bytes, ...rest }] = appended as [Record<string, unknown>];
  assert.deepEqual(rest, { step: "ledger.step_blocks", duration_ms: 0, built: 1, failed: [], left: 0, different: [], audited: 0 });
  assert.ok(Number(keptBytes) > 0 && Number(bytes) > 0);
  pass = undefined;
  assert.deepEqual(await postedReviewsOfLastDay(dir, NOW), first);
  assert.equal(pass, undefined, "a hit starts nothing");
});

test("W1-T19742: one pass runs at a time, the next waits, and what failed is not tried again", async () => {
  let now = NOW, finish: (pass: StepBlocksPass) => void = () => {};
  const seen: string[][] = [], appended: Record<string, unknown>[] = [];
  const start = stepBlocksBuilder({ ...fixedClock(NOW), now: () => now }, (row) => void appended.push(row),
    (_dir, except) => { seen.push([...except]); return new Promise((resolve) => { finish = resolve; }); });
  const first = start("/s");
  assert.ok(first);
  assert.equal(start("/s"), undefined, "one runs");
  finish(told({ failed: ["x.gz"], failedAttempts: ["/s/x.gz\0key"] }));
  await first;
  assert.equal(start("/s"), undefined, "one has just ended");
  now += 5 * 60_000;
  const second = start("/s");
  assert.ok(second);
  finish(told());
  await second;
  assert.deepEqual(seen, [[], ["/s/x.gz\0key"]]);
  assert.deepEqual(appended.map((row) => row.failed), [["x.gz"], []]);
});

test("W1-T19742: a pass that breaks rejects, and its row says why", async (t) => {
  const dir = state(t);
  writeFileSync(join(dir, "cache"), "a file where the folder goes");
  await assert.rejects(stepBlocksPassInWorker(dir, new Set()), /ENOTDIR|EEXIST/);
  const appended: Record<string, unknown>[] = [];
  await stepBlocksBuilder(fixedClock(NOW), (row) => void appended.push(row))(dir);
  assert.match(String(appended[0]?.error), /ENOTDIR|EEXIST/);
});

test("W1-T19742: a wrong file or a broken pass files an incident, and a sound pass files none", async () => {
  const found = async (run: () => Promise<StepBlocksPass>) => {
    const rows: IncidentInvariantRow[] = [];
    await stepBlocksBuilder(fixedClock(NOW), (row) => void rows.push({ ts: new Date(NOW).toISOString(), ...row }), run)("/s");
    return evaluateIncidentInvariants(rows, NOW + 60_000).filter((finding) => finding.ruleId === "ledger-step-blocks-wrong");
  };
  assert.deepEqual(await found(async () => told({ built: 2, audited: 1, failed: ["torn.gz"] })), []);
  const [wrong] = await found(async () => told({ different: ["a.gz"] }));
  assert.equal(wrong!.message, "step block files of 1 ledger archive(s) did not hold their archive's rows: a.gz; last build error: none");
  assert.equal((invariantFindingLedgerLine(wrong!, NOW) as unknown as Record<string, unknown>).template_id, "invariant.ledger-step-blocks-wrong");
  const [broken] = await found(async () => { throw new Error("no space"); });
  assert.match(broken!.message, /of 0 ledger archive\(s\).*none; last build error: Error: no space$/);
});

test("W1-T19742: the daemon is the process that builds", () => {
  const main = readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8");
  assert.match(main, /if \(cmd === "daemon"\) \{\s+buildMissedStepBlocks\(stepBlocksBuilder\(systemClock,/);
});
