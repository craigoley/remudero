import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEP_REVIEW_ENGINE_REVISION } from "#src/lib/dep-review.js";
import { SHARED_COMMITS_REFUSED_STEP } from "#src/lib/shared-commits-guard.js";
import { type Config } from "#src/lib/config.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const now = Date.parse("2026-12-13T17:00:00Z");
const head = "a".repeat(40);
const taskId = "dep-review-PR49";
const pr: OpenPrView = {
  prNumber: 49, prUrl: "https://github.com/craigoley/remudero/pull/49",
  headSha: head, headRefName: "dependabot/npm_and_yarn/example-1.2.3",
  isDependabot: true, autoMergeArmed: false, reviewState: "success", checksState: "green",
  lastActivityAt: new Date(now).toISOString(), unmetCriteria: [], priorStrikes: 0, mergeState: "clean",
};

function history(state: "unreadable" | "blocked" = "unreadable") {
  const detail = state === "unreadable" ? "shared commits: git read failed" : "shared commits: unmerged parent";
  const identity = { pr_number: pr.prNumber, head_sha: head, pr_url: pr.prUrl };
  return [
    { ...identity, task_id: taskId, step: "dep-review.decided", decision: "arm" },
    { ...identity, task_id: "SWEEP", step: SHARED_COMMITS_REFUSED_STEP, outcome: state, reason: detail },
    { ...identity, task_id: taskId, step: "automerge.arm_skipped", outcome: "stack-parent-refused", error: detail },
    { ...identity, task_id: "SWEEP", step: "sweep.disposed", disposition: "dep-review", acted: true,
      dep_review_outcome: "arm", dep_review_engine_revision: DEP_REVIEW_ENGINE_REVISION },
  ];
}

function fixture(initial: ReadonlyArray<Record<string, unknown>>, armOutcome: "armed" | "hold-refused" = "armed",
  over: Partial<SweepDeps> = {}) {
  const rows = [...initial];
  const arms: Array<{ pr: OpenPrView; mode?: string }> = [];
  let decisions = 0;
  const deps: SweepDeps = {
    arm: (pr, mode) => {
      arms.push({ pr, mode });
      rows.push({ step: armOutcome === "armed" ? "automerge.armed" : "automerge.arm_skipped",
        outcome: armOutcome, pr_number: pr.prNumber, pr_url: pr.prUrl, head_sha: pr.headSha, task_id: pr.taskId });
      return armOutcome;
    },
    close: () => assert.fail("never closes the dependency PR"),
    dispatchFix: () => assert.fail("never dispatches the dependency PR to fix"),
    escalate: () => assert.fail("never escalates the dependency PR"),
    depReview: () => { decisions++; return "hold"; },
    ledgerPath: "/nonexistent-rmd-w1-t16859/ledger.ndjson", runId: "w1-t16859", now: () => now,
    readLedger: () => rows.slice(), appendLine: (_path, row) => { rows.push(row); },
    ...over,
  };
  return { arms, rows, decisions: () => decisions, run: (view = pr) => runSweep([view], deps),
    light: () => runSweepLightPass([pr], deps) };
}

test("W1-T16859 criterion 1: a green unarmed head retries the previous unreadable arm without redeciding the dependency", async () => {
  const f = fixture(history());
  await f.run();
  await f.run();
  assert.equal(f.decisions(), 0);
  assert.deepEqual(f.arms.map(({ pr, mode }) => [pr.prNumber, pr.headSha, pr.taskId, mode]),
    [[49, head, taskId, "dependabot-retry"]]);
});

test("W1-T16859 criterion 2: blocked, armed, or non-green heads do not retry the prior arm", async () => {
  for (const [rows, view] of [
    [history("blocked"), pr],
    [history(), { ...pr, autoMergeArmed: true }],
    [history(), { ...pr, checksState: "red" }],
  ] as const) {
    const f = fixture(rows);
    await f.run(view);
    assert.deepEqual(f.arms, []);
  }
});

test("W1-T16859 criterion 3: only the paired unreadable arm receipt can reenter the existing arm effect", async () => {
  for (const decision of ["hold", "escalate", "refuse", "migrate"]) {
    const f = fixture([...history(), { ...history()[0], decision }]);
    await f.run();
    assert.deepEqual(f.arms, []);
  }
  const f = fixture(history(), "hold-refused");
  await f.run();
  await f.run();
  assert.equal(f.arms.length, 1, "an existing guard refusal still takes effect and supersedes the transient one");
  const wrongHead = fixture(history().map((row) => row.step === SHARED_COMMITS_REFUSED_STEP ? { ...row, head_sha: "b".repeat(40) } : row));
  await wrongHead.run();
  assert.deepEqual(wrongHead.arms, []);
});

test("an actionable light pass retries too, and does not repeat a successful attempt", async () => {
  const f = fixture(history());
  await f.light();
  await f.light();
  assert.equal(f.arms.length, 1);
  assert.equal(f.decisions(), 0);
});

test("a later decision cannot borrow an unreadable refusal from its predecessor", async () => {
  const rows = history();
  const f = fixture([...rows, rows[0]!]);
  await f.run();
  assert.deepEqual(f.arms, []);
});

test("the retry needs a fresh published review and green checks on the same unarmed PR", async () => {
  const facts = { prNumber: 49, headSha: head, state: "open", autoMergeArmed: false,
    mergeable: true, mergeableState: "clean", baseSha: "c".repeat(40), reviewPublished: true, checksGreen: true };
  for (const live of [undefined, { ...facts, headSha: "b".repeat(40) }, { ...facts, prNumber: 50 },
    { ...facts, state: "closed" }, { ...facts, autoMergeArmed: true }, { ...facts, checksGreen: false },
    { ...facts, reviewPublished: false }]) {
    const f = fixture(history(), "armed", { readArmFacts: () => live });
    await f.run();
    assert.deepEqual(f.arms, []);
  }
  const f = fixture(history(), "armed", { readArmFacts: () => facts });
  await f.run();
  assert.equal(f.arms.length, 1);
});

test("the production arm adapter binds the originating decision to the live head immediately before the arm checks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-dep-arm-retry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const live = { state: "open", draft: false, auto_merge: null, head: { sha: head } };
  let reply: unknown = live;
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root } as Config, ledgerPath: join(root, "ledger.ndjson"),
    runId: "retry-test", plan: { tasks: [], byId: new Map() }, policy: DEFAULT_SWEEP_POLICY, log: () => {},
    contributorAdmissionImpl: async () => {},
    readJsonImpl: async (request, opts) => {
      assert.deepEqual(request, ["api", "repos/craigoley/remudero/pulls/49"]);
      assert.equal(opts?.fresh, true);
      return reply;
    },
    armImpl: async (url, key, deps) => {
      assert.equal(key, taskId);
      assert.equal(deps?.checksGreenReviewed, undefined);
      return await deps!.headSha(url) === head ? "armed" : "head-unavailable";
    },
  });
  const attempt = () => effects.arm({ ...pr, taskId }, "dependabot-retry");
  assert.equal(await attempt(), "armed");
  for (const moved of [{ ...live, state: "closed" }, { ...live, draft: true }, { ...live, auto_merge: {} },
    { ...live, head: { sha: "b".repeat(40) } }]) {
    reply = moved;
    await assert.rejects(async () => attempt(), /requires the same open, ready and unarmed head/);
  }
});

test("another sweep cannot arm an in-flight retry or reuse the old refusal after evidence changes", async () => {
  let changed = false;
  let notifyStarted!: () => void;
  let allowRead!: () => void;
  const reading = new Promise<void>(resolve => { notifyStarted = resolve; });
  const gate = new Promise<void>(resolve => { allowRead = resolve; });
  const historyRows = history();
  const f = fixture(historyRows, "armed", {
    readArmFacts: async () => {
      notifyStarted();
      await gate;
      if (changed) f.rows.push({ ...historyRows[0], decision: "hold" });
      return { prNumber: 49, headSha: head, state: "open", autoMergeArmed: false,
        mergeable: true, mergeableState: "clean", baseSha: "c".repeat(40), reviewPublished: true, checksGreen: true };
    },
  });
  const first = f.run();
  await reading;
  try {
    await f.run();
  } finally {
    changed = true;
    allowRead();
  }
  await first;
  assert.deepEqual(f.arms, []);
});

test("ledger rotation preserves both the retry evidence and a later failed arm that supersedes it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-dep-arm-rotation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const superseded of [false, true]) {
    const ledgerPath = join(root, `ledger-${superseded}.ndjson`);
    const rows: Record<string, unknown>[] = history();
    if (superseded) rows.push({ ...rows[2]!, step: "automerge.arm_failed", outcome: "direct-merge-failed" });
    const stamped = rows.map((row, index) => ({
      run_id: `retry-history-${index}`, ts: new Date(now - (rows.length - index) * 1_000).toISOString(), ...row,
    }));
    const noise = Array.from({ length: 100 }, (_, index) => ({
      run_id: `noise-${index}`, task_id: "SWEEP", ts: new Date(now).toISOString(), step: "fixture.noise",
    }));
    writeFileSync(ledgerPath, [...stamped, ...noise].map((row) => JSON.stringify(row)).join("\n") + "\n");
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 4_000 }).rotated, true);
    const rotated = fixture(readLedgerLines(ledgerPath));
    await rotated.run();
    assert.equal(rotated.arms.length, superseded ? 0 : 1);
  }
});
