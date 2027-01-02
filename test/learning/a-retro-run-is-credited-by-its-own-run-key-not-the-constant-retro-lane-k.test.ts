import assert from "node:assert/strict";
import { test } from "node:test";
import {
  gatherRuns, ownBranchOf, retroRunCreditKey, runlessMergesSince, shippedSince,
  type GitLogCommit, type LedgerRecord, type ShippedGithub,
} from "#src/lib/retro.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 0, minute)).toISOString();
const retroRun = (epoch: number, minute: number): LedgerRecord[] => [
  { ts: at(minute), run_id: `RETRO-${epoch}`, task_id: "RETRO", task_class: "plan", step: "run.start", type: "retro" },
  { ts: at(minute), run_id: `RETRO-${epoch}`, task_id: "RETRO", step: "verdict", verdict: "blocked_ci" },
];
const prUrl = (n: number) => `https://github.com/o/r/pull/${n}`;

/** A gateway that, like the production one, answers one PR per trailer key, and records each lookup. */
function gateway(byKey: Record<string, { number: number; head: string; mergedAt?: string }>, commits: GitLogCommit[] = []) {
  const lookups: string[] = [];
  const gh: ShippedGithub = {
    findMergedByTrailer: (key) => {
      lookups.push(key);
      const hit = byKey[key];
      return hit ? { number: hit.number, url: prUrl(hit.number), ...(hit.mergedAt ? { mergedAt: hit.mergedAt } : {}) } : null;
    },
    headRefName: (url) => Object.values(byKey).find((v) => prUrl(v.number) === url)?.head,
    mergedCommits: () => commits,
  };
  return { gh, lookups };
}

test("W1-T20402 criterion 1: a retro run whose PR merged after its verdict is credited through its own RETRO-<epoch> trailer", () => {
  const runs = gatherRuns(retroRun(111, 1));
  const { gh } = gateway({
    RETRO: { number: 18670, head: ownBranchOf("RETRO-999") },
    "RETRO-111": { number: 25523, head: ownBranchOf("RETRO-111"), mergedAt: at(30) },
  });
  const { shipped, discrepancies } = shippedSince(runs, at(0), gh);
  assert.deepEqual(shipped.map((s) => [s.runId, s.prUrl, s.source]), [["RETRO-111", prUrl(25523), "github"]]);
  assert.equal(discrepancies.some((d) => d.includes("REJECTED")), false);
});

test("W1-T20402 criterion 2: the retro trailer lookup is never issued under the constant RETRO key", () => {
  const runs = [...gatherRuns(retroRun(111, 1)), ...gatherRuns(retroRun(222, 2))];
  const { gh, lookups } = gateway({});
  shippedSince(runs, at(0), gh);
  assert.deepEqual(lookups.sort(), ["RETRO-111", "RETRO-222"]);
  assert.equal(lookups.includes("RETRO"), false);
});

test("W1-T20402 criterion 3: retroRunCreditKey returns the run's own key for a retro row and the task id otherwise", () => {
  const [retro] = gatherRuns(retroRun(333, 1));
  assert.equal(retroRunCreditKey(retro), "RETRO-333");
  const [task] = gatherRuns([
    { ts: at(1), run_id: "attempt-1", task_id: "W1-T1", task_class: "src", step: "run.start", type: "implement" },
  ]);
  assert.equal(retroRunCreditKey(task), "W1-T1");
});

test("W1-T20402 criterion 4: a retro's own trailered merge is not reported as a run-less merge", () => {
  const runs = gatherRuns(retroRun(444, 1));
  const commits: GitLogCommit[] = [
    { sha: "a", date: at(30), subject: "chore(plan): sync", message: "chore(plan): sync\n\nRemudero-Task: RETRO-444\n" } as GitLogCommit,
  ];
  const ids = new Set(runs.flatMap((r) => [r.taskId, retroRunCreditKey(r)]));
  assert.deepEqual(runlessMergesSince(commits, at(0), ids), []);
  assert.equal(runlessMergesSince(commits, at(0), new Set(runs.map((r) => r.taskId))).length, 1);
});

test("W1-T20402 criterion 5: a retro trailer whose PR head is another run's branch is still REJECTED, never credited", () => {
  const runs = gatherRuns(retroRun(555, 1));
  const { gh } = gateway({ "RETRO-555": { number: 18670, head: ownBranchOf("RETRO-1794737755052"), mergedAt: at(30) } });
  const { shipped, discrepancies } = shippedSince(runs, at(0), gh);
  assert.deepEqual(shipped, []);
  assert.equal(discrepancies.filter((d) => d.includes("REJECTED")).length, 1);
});

test("W1-T20402 criterion 6: a task's Remudero-Task credit resolves through the same lookup and ownership assert as before", () => {
  const runs = gatherRuns([
    { ts: at(1), run_id: "attempt-7", task_id: "W1-T7", task_class: "src", step: "run.start", type: "implement" },
    { ts: at(1), run_id: "attempt-7", step: "verdict", verdict: "blocked_ci" },
  ]);
  const good = gateway({ "W1-T7": { number: 70, head: ownBranchOf("attempt-7"), mergedAt: at(30) } });
  const ok = shippedSince(runs, at(0), good.gh);
  assert.deepEqual(good.lookups, ["W1-T7"]);
  assert.deepEqual(ok.shipped.map((s) => [s.taskId, s.prUrl]), [["W1-T7", prUrl(70)]]);
  const foreign = gateway({ "W1-T7": { number: 71, head: ownBranchOf("attempt-8"), mergedAt: at(30) } });
  const bad = shippedSince(runs, at(0), foreign.gh);
  assert.deepEqual(bad.shipped, []);
  assert.equal(bad.discrepancies.filter((d) => d.includes("REJECTED")).length, 1);
});

test("W1-T20402 criterion 7: a retro run's own ledger merged verdict still credits from its own run branch", () => {
  const rows: LedgerRecord[] = [
    { ts: at(1), run_id: "RETRO-777", task_id: "RETRO", task_class: "plan", step: "run.start", type: "retro" },
    { ts: at(2), run_id: "RETRO-777", step: "verdict", verdict: "merged", pr_url: prUrl(77) },
  ];
  const { gh, lookups } = gateway({ "RETRO-777": { number: 77, head: ownBranchOf("RETRO-777") } });
  const { shipped } = shippedSince(gatherRuns(rows), at(0), gh);
  assert.deepEqual(shipped.map((s) => [s.runId, s.prUrl, s.source]), [["RETRO-777", prUrl(77), "ledger"]]);
  assert.deepEqual(lookups, []);
});
