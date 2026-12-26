import assert from "node:assert/strict";
import test from "node:test";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { runPlanScopedFixRound } from "#test/helpers/run-task-test.js";

const HEAD = "a".repeat(40);
const MOVED = "c".repeat(40);
const SHARD = "plan/tasks.d/W1-T5543-fixture.yaml";
const BODY = `## Acceptance\n- the shard is filed | grep: id: W1-T5543 in ${SHARD}`;
const failing: PlanPrPreflightResult = { ok: false, failures: [{ check: "lint-plan", firstLine: "rationale is missing" }], unreadable: [] };

type Row = Record<string, unknown>;

/** One plan round over a stubbed git, in either mode; the worker either throws `boom` or leaves the head where `headAfter` says. */
async function round(mode: "plan-gate" | "plan-conflict", worker: { throws?: string; headAfter?: string }) {
  const rows: Row[] = [];
  let spawned = false;
  const result = await runPlanScopedFixRound({
    pr: {
      prNumber: 9000, prUrl: "https://github.com/acme/remudero/pull/9000", headSha: HEAD, headRefName: "ci-learning-landing-1",
      isPlanFiling: true, checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 1,
      lastActivityAt: new Date().toISOString(), autoMergeArmed: false, body: BODY,
    },
    worktreePath: "/fixture", title: "chore(plan): file fixture", body: BODY, conflict: mode === "plan-conflict",
    task: { id: "PR-9000", title: "fixture", files: [SHARD] },
    deps: {
      runGit(args: string[]) {
        if (args[0] === "rev-parse") return spawned ? worker.headAfter ?? HEAD : HEAD;
        if (args[0] === "diff") return `${SHARD}\0`;
        return "";
      },
      preflight: async () => failing,
      spawn: async () => {
        spawned = true;
        if (worker.throws) throw new Error(worker.throws);
        return "";
      },
      push: async () => { assert.fail("a refused round pushes nothing"); },
      updateMetadata: async () => { assert.fail("no metadata was proposed"); },
      log: (step: string, extra: Row) => { rows.push({ step, ...extra }); },
    },
  } as never);
  return { result, rows, byStep: (step: string) => rows.filter((row) => row.step === step) };
}

for (const mode of ["plan-gate", "plan-conflict"] as const) {
  test(`W1-T15808 criterion 1: a plan-round error row carries its round id, strike and mode (${mode})`, async () => {
    const { result, byStep } = await round(mode, { throws: "boom" });
    assert.equal(result.outcome, "refused");
    assert.equal(result.reason, "boom");
    const [error] = byStep("sweep.plan_round.error");
    const [done] = byStep("fix.done");
    assert.ok(error && done, "both the error row and the fix.done receipt are logged");
    assert.equal(typeof done.round_id, "string");
    assert.equal(error.round_id, done.round_id);
    assert.equal(error.strike, 2);
    assert.equal(error.strike, done.strike);
    assert.equal(error.mode, mode);
    assert.equal(error.mode, done.mode);
    assert.equal(error.pr_number, 9000);
    assert.equal(error.head_sha, HEAD);
    assert.equal(error.reason, "boom");
  });

  test(`W1-T15808 criterion 1: an error before any round exists carries no round fields (${mode})`, async () => {
    const rows: Row[] = [];
    const result = await runPlanScopedFixRound({
      pr: {
        prNumber: 9000, prUrl: "https://github.com/acme/remudero/pull/9000", headSha: HEAD, headRefName: "ci-learning-landing-1",
        isPlanFiling: true, checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0,
        lastActivityAt: new Date().toISOString(), autoMergeArmed: false, body: BODY,
      },
      worktreePath: "/fixture", title: "t", body: BODY, conflict: mode === "plan-conflict",
      task: { id: "PR-9000", title: "fixture", files: [SHARD] },
      deps: {
        runGit() { throw new Error("git exploded"); },
        preflight: async () => failing, spawn: async () => "", push: async () => {}, updateMetadata: async () => {},
        log: (step: string, extra: Row) => { rows.push({ step, ...extra }); },
      },
    } as never);
    assert.equal(result.outcome, "refused");
    const [error] = rows.filter((row) => row.step === "sweep.plan_round.error");
    assert.ok(error);
    assert.equal("round_id" in error, false);
    assert.equal("strike" in error, false);
    assert.equal("mode" in error, false);
    assert.equal(rows.some((row) => row.step === "fix.done"), false);
  });

  test(`W1-T15808 criterion 2: a refused plan round still logs its commit-refused and done receipts (${mode})`, async () => {
    const { result, byStep } = await round(mode, { headAfter: MOVED });
    assert.equal(result.outcome, "refused");
    assert.equal(result.reason, "the worker moved the plan round head");
    assert.equal(byStep("sweep.plan_round.error").length, 0, "a plain refusal logs no error row");
    const [refused] = byStep("fix.commit_refused");
    const [done] = byStep("fix.done");
    assert.ok(refused && done);
    assert.equal(refused.reason, "the worker moved the plan round head");
    assert.equal(done.subtype, "commit_refused");
    for (const row of [refused, done]) {
      assert.equal(row.mode, mode);
      assert.equal(row.strike, 2);
      assert.equal(row.task_id, "PR-9000");
      assert.equal(row.pr_number, 9000);
      assert.equal(row.head_sha, HEAD);
      assert.equal(row.repository, "acme/remudero");
    }
    assert.equal(refused.round_id, done.round_id);
  });

  test(`W1-T15808 criterion 2: an errored plan round still logs its commit-refused and done receipts unchanged (${mode})`, async () => {
    const { byStep } = await round(mode, { throws: "boom" });
    const [refused] = byStep("fix.commit_refused");
    const [done] = byStep("fix.done");
    assert.equal(refused?.reason, "boom");
    assert.equal(done?.subtype, "commit_refused");
    assert.equal(refused?.round_id, done?.round_id);
  });
}
