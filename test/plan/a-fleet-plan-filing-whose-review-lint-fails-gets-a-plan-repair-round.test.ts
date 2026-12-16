import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rotateLedger } from "#src/lib/ledger.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { PLAN_LINT_REPAIR_STEP, repairPlanFilingLint, type PlanFilingLintRepairIo, type PlanFilingLintRepairOutcome } from "#src/lib/plan-filing-lint-repair.js";
import type { PlanLintOutcome } from "#src/lib/review.js";

const HEAD = "a".repeat(40);
const REPAIRED = "b".repeat(40);
const SHARD = "plan/tasks.d/WRECK-T23-fixture.yaml";
const BARE = "grep-proof-bare-identifier";
const VIOLATION = `WRECK-T23 [${BARE}] criterion 6 \`grep: SoundSwitch in src/game/Hud.tsx\` uses a bare identifier`;
// The FAIL text review.ts posts for a plan-only filing whose lint ran and refused (planLintRefusalText).
const LINT_FAIL = `remudero-review: FAIL — lint-plan: ${VIOLATION}`;
const filing: OpenPrView = {
  prNumber: 74, prUrl: "https://github.com/acme/wreckterra/pull/74", headSha: HEAD,
  headRefName: "run-PLAN-expand-1796802966923", isPlanFiling: true, planFilingSource: "github-files",
  checksState: "green", reviewState: "failure", reviewSummary: LINT_FAIL, unmetCriteria: [], criteriaRecoverable: false,
  priorStrikes: 0, lastActivityAt: new Date().toISOString(), autoMergeArmed: false,
  body: "Plan filing for WRECK-T23.",
};
const peer = { ...filing, prNumber: 75, headRefName: "run-WRECK-T1-1", isPlanFiling: false, reviewState: "success",
  reviewSummary: undefined, criteriaRecoverable: undefined } as OpenPrView;

function sweepDeps(outcome: () => PlanFilingLintRepairOutcome) {
  const ledger: Record<string, unknown>[] = [];
  const calls: number[] = [];
  const escalations: number[] = [];
  const deps = {
    runId: "plan-lint-repair-test", ledgerPath: "/dev/null/ledger", readLedger: () => ledger,
    appendLine: (_: string, line: Record<string, unknown>) => ledger.push(line),
    arm() {}, close() {}, postReview: async () => {},
    dispatchFix() { assert.fail("a plan filing never enters the code rung"); },
    escalate(pr: OpenPrView) { escalations.push(pr.prNumber); },
    readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", title: "chore(plan): --mode=expand — add WRECK-T23" }),
    repairPlanFilingLint: async (pr: OpenPrView) => { calls.push(pr.prNumber); return outcome(); },
  } as unknown as SweepDeps;
  const disposed = () => ledger.findLast((l) => l.step === "sweep.disposed" && l.pr_number === filing.prNumber);
  return { deps, ledger, calls, escalations, disposed };
}

const SHARD_TEXT = [
  "- id: WRECK-T23",
  "  verify: auto",
  "  files:",
  "    - src/game/Hud.tsx",
  "  acceptance:",
  "    - claim: \"The HUD carries the sound switch\"",
  "      proof: \"grep: SoundSwitch in src/game/Hud.tsx\"",
  "",
].join("\n");

function moduleIo(lints: PlanLintOutcome[]) {
  const files = new Map([[SHARD, SHARD_TEXT]]);
  const committed: string[][] = [];
  const pushed: string[] = [];
  const io: PlanFilingLintRepairIo = {
    headSha: HEAD,
    changedShards: async () => [SHARD],
    read: async (path) => files.get(path)!,
    write: async (path, text) => { files.set(path, text); },
    facts: { pathExists: () => true },
    lint: async () => lints.shift()!,
    commit: async (_message, paths) => { committed.push(paths); return REPAIRED; },
    push: async (sha) => { pushed.push(sha); },
  };
  return { io, files, committed, pushed };
}
const ran = (violations: string[]): PlanLintOutcome => ({ ran: true, label: "lint-plan changed-task pass (offline)", checked: 1, violations });

test("W1-T17000 criterion 1: a fleet filing whose only red is its review's lint FAIL gets one repair that pushes the word-bounded proof, and waits instead of escalating", async () => {
  const { deps, ledger, calls, escalations, disposed } = sweepDeps(() => ({ outcome: "pushed", headSha: REPAIRED,
    checks: [BARE], repaired: ["grep-word-bound:WRECK-T23"] }));
  await runSweep([filing, peer], deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(calls, [filing.prNumber]);
  assert.deepEqual(escalations, [], "a pushed repair opens no needs-human escalation");
  assert.equal(disposed()?.disposition, "wait");
  const row = ledger.find((l) => l.step === PLAN_LINT_REPAIR_STEP)!;
  assert.equal(row.head_sha, HEAD);
  assert.equal(row.outcome, "pushed");
  assert.equal(row.pushed_head_sha, REPAIRED);
  assert.deepEqual(row.checks, [BARE]);

  // The module: the review's lint names the bare identifier; the repaired shard carries the same word-bounded proof the
  // planner's draft repair derives, and the commit is pushed only after the re-lint reads clean.
  const mod = moduleIo([ran([VIOLATION]), ran([])]);
  const outcome = await repairPlanFilingLint(mod.io);
  assert.deepEqual(outcome, { outcome: "pushed", headSha: REPAIRED, checks: [BARE], repaired: ["grep-word-bound:WRECK-T23"] });
  assert.match(mod.files.get(SHARD)!, /proof: "grep: \\\\bSoundSwitch\\\\b in src\/game\/Hud\.tsx"/);
  assert.deepEqual(mod.committed, [[SHARD]]);
  assert.deepEqual(mod.pushed, [REPAIRED]);
});

test("W1-T17000 criterion 2: a second pass on the same head dispatches no second repair, and a repair that changed nothing keeps the escalation", async () => {
  const pushedDeps = sweepDeps(() => ({ outcome: "pushed", headSha: REPAIRED, checks: [BARE], repaired: ["grep-word-bound:WRECK-T23"] }));
  await runSweep([filing, peer], pushedDeps.deps, DEFAULT_SWEEP_POLICY);
  await runSweep([filing, peer], pushedDeps.deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(pushedDeps.calls, [filing.prNumber], "one repair per observed head");
  // The head the repair pushed fails its review again: no second repair, and origin/main's escalation path holds.
  await runSweep([{ ...filing, headSha: REPAIRED }, peer], pushedDeps.deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(pushedDeps.calls, [filing.prNumber], "a repair's own push is never repaired again");
  assert.equal(pushedDeps.disposed()?.disposition, "blocked-ambiguous");
  assert.match(String(pushedDeps.disposed()?.reason), /criteria unrecoverable/);

  const unchanged = sweepDeps(() => ({ outcome: "declined", reason: "draft repair changed no shard", checks: [BARE] }));
  for (let pass = 0; pass < 2; pass++) await runSweep([filing, peer], unchanged.deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(unchanged.calls, [filing.prNumber]);
  assert.equal(unchanged.disposed()?.disposition, "blocked-ambiguous");
  assert.match(String(unchanged.disposed()?.reason), /criteria unrecoverable/);
  assert.equal(unchanged.ledger.filter((l) => l.step === PLAN_LINT_REPAIR_STEP && l.outcome === "declined").length, 1);

  // The module: an already word-bounded shard is left alone, nothing is committed or pushed.
  const mod = moduleIo([ran([VIOLATION])]);
  mod.files.set(SHARD, SHARD_TEXT.replace("grep: SoundSwitch", "grep: \\\\bSoundSwitch\\\\b"));
  assert.deepEqual(await repairPlanFilingLint(mod.io), { outcome: "declined", reason: "draft repair changed no shard", checks: [BARE] });
  assert.deepEqual([mod.committed, mod.pushed], [[], []]);
});

test("W1-T17000 criterion 3: invariant:unrepairable-lint-still-escalates — a lint FAIL naming a check draft repair does not own gets no repair and keeps origin/main's escalation", async () => {
  const stale = `WRECK-T23 [proof-grep-already-true] criterion 6 \`grep:\` pattern "SoundSwitch" ALREADY MATCHES`;
  for (const lints of [[ran([stale, VIOLATION])], [ran(["plan/policy.yaml: unreadable"])], [{ ran: false, reason: "lint-plan exited 1 with no summary" } as PlanLintOutcome],
    [ran([VIOLATION]), ran([stale])]]) {
    const mod = moduleIo(lints);
    const outcome = await repairPlanFilingLint(mod.io);
    assert.equal(outcome.outcome, "declined", JSON.stringify(lints));
    assert.deepEqual(mod.pushed, [], "nothing unrepaired is ever pushed");
  }

  const { deps, calls, escalations, disposed } = sweepDeps(() => ({ outcome: "declined",
    reason: "draft repair owns no remedy for proof-grep-already-true", checks: ["proof-grep-already-true", BARE] }));
  await runSweep([filing, peer], deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(calls, [filing.prNumber]);
  assert.equal(disposed()?.disposition, "blocked-ambiguous");
  assert.match(String(disposed()?.reason), /criteria unrecoverable/);

  // A review FAIL that names no lint-plan violation never reaches the repair.
  const other = sweepDeps(() => assert.fail("a non-lint FAIL is not this repair's"));
  await runSweep([{ ...filing, reviewSummary: "remudero-review: FAIL — the shard misstates its acceptance" }, peer], other.deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(other.calls, []);
  assert.equal(other.disposed()?.disposition, "blocked-ambiguous");
  void escalations;
});

test("W1-T17000 criterion 2: a repair row rotated out of the live ledger still stands its pushed head down", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-plan-lint-repair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const ts = new Date(Date.now() - 3_600_000).toISOString();
  const prior = { ts, run_id: "SWEEP-old", task_id: "SWEEP", step: PLAN_LINT_REPAIR_STEP, pr_number: filing.prNumber,
    head_sha: HEAD, outcome: "pushed", checks: [BARE], pushed_head_sha: REPAIRED, repaired: ["grep-word-bound:WRECK-T23"] };
  const noise = Array.from({ length: 100 }, (_, n) => ({ ts, run_id: "x", step: "ci.polling", detail: "x".repeat(300), n }));
  writeFileSync(ledgerPath, [prior, ...noise].map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 20_000, smoothingWindowMs: 0 }).rotated, true);
  writeFileSync(ledgerPath, "");
  const calls: number[] = [];
  const deps = {
    runId: "plan-lint-repair-rotated", ledgerPath, arm() {}, close() {}, postReview: async () => {}, escalate() {},
    dispatchFix() { assert.fail("a plan filing never enters the code rung"); },
    readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", title: "chore(plan): --mode=expand — add WRECK-T23" }),
    repairPlanFilingLint: async (pr: OpenPrView) => { calls.push(pr.prNumber); return { outcome: "declined", reason: "x", checks: [] }; },
  } as unknown as SweepDeps;
  await runSweep([{ ...filing, headSha: REPAIRED }, peer], deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(calls, [], "the archived repair row bounds the lineage");
  await runSweep([{ ...filing, headSha: "c".repeat(40) }, peer], deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(calls, [filing.prNumber], "a head outside that lineage is still repaired: the archive was read, not refused");
});
