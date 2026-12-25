import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { decideSweepArm, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// OBSERVED on the core daemon, 2026-12-25: 19,299 whole review.posted rows held 102 MiB for the life of the process.
const NOW = Date.parse("2026-11-23T00:30:00Z");
const HEAD = "head-18941";
const pr = (n: number): OpenPrView => ({
  prNumber: n, prUrl: `https://github.com/craigoley/remudero/pull/${n}`, taskId: `W1-T${n}`, reviewState: "success", checksState: "green",
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: "2026-11-22T23:00:00Z", headSha: HEAD, autoMergeArmed: false,
});
const posted = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ts: "2026-11-22T22:00:00.000Z", run_id: "DAEMON-1", task_id: `W1-T${n}`, step: "review.posted", context: "remudero-review",
  state: "success", pr_url: `https://github.com/craigoley/remudero/pull/${n}`, head_sha: HEAD, proof_exec: ["executed_pass"],
  capped: false, keyword_only: false, plan_only: false, evaluator_provenance: { contract: "a long text ".repeat(200) }, ...over,
});

test("W1-T18941 criterion 2: the arm history keeps seven fields of a verdict and decides as the whole rows do", async (t) => {
  const cases = [
    { n: 1, rows: [posted(1)] },
    { n: 2, rows: [posted(2, { capped: true, proof_exec: ["exec_error"] })] },
    { n: 3, rows: [posted(3, { capped: true, plan_only: true })] },
    { n: 4, rows: [posted(4, { head_sha: "another-head" })] },
    { n: 5, rows: [posted(5, { capped: undefined })] },
    { n: 6, rows: [posted(6, { capped: true }), posted(6, { ts: "2026-11-22T22:10:00.000Z" })] },
    { n: 7, rows: [posted(7, { task_id: undefined })] },
  ];
  const archived = cases.flatMap((c) => c.rows);
  const { dir } = writeLedger([{ ts: "2026-11-22T23:00:00.000Z", run_id: "DAEMON-1", step: "noise.row" }], {
    scope: t, rotations: [{ at: "2026-11-22T23:00:00.000Z", rows: archived, gz: true }],
  });
  const armed: number[] = [];
  const deps: SweepDeps = {
    arm: (p) => { armed.push(p.prNumber); }, disarmAutoMerge: () => {}, withdrawStackAutoMerge: () => {}, postReview: () => {},
    close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-T18941",
    now: () => NOW, log: () => {},
  };
  await runSweep(cases.map((c) => pr(c.n)), deps);
  const whole = cases.filter((c) => decideSweepArm(pr(c.n), [], undefined, () => ({ complete: true, lines: archived })).arm).map((c) => c.n);
  assert.deepEqual(armed.sort((a, b) => a - b), whole);
  assert.ok(whole.length > 0 && whole.length < cases.length, "control: some of these verdicts arm and some don't");

  const digests = join(dir, "cache", "rotation-digests", "sweep%2Earm-verdict-history");
  const kept = readdirSync(digests).flatMap((name) =>
    (JSON.parse(readFileSync(join(digests, name), "utf8")) as { read: { rows: Array<Record<string, unknown>> } }).read.rows);
  assert.equal(kept.length, archived.length);
  assert.deepEqual([...new Set(kept.flatMap(Object.keys))].sort(), ["capped", "head_sha", "plan_only", "pr_url", "step", "task_id", "ts"]);
});
