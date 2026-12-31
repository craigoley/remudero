import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lintPlanForReview, type PlanLintChildResult } from "#src/lib/plan-lint-review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T20355: a review's plan lint that crashed before its summary runs once more before the review fails for it.

const CRASH: PlanLintChildResult = { status: 2, signal: null, stdout: "", stderr:
  "RmdError: selected instance registry unavailable (timeout)\n    at withInstanceRegistryRuntime (/src/a.ts:1:1)\n    at main (/src/b.ts:2:2)\n" };
const CLEAN: PlanLintChildResult = { status: 0, signal: null, stdout: "rmd lint-plan: 1 task(s) checked (1 new/changed vs x) — 0 failing, 0 warning(s)\n", stderr: "" };
const VIOLATION: PlanLintChildResult = { status: 1, signal: null, stderr: "",
  stdout: "✗ X-T1: 1 violation(s)\n    [sizing] too wide\nrmd lint-plan: 1 task(s) checked (1 new/changed vs x) — 1 failing, 0 warning(s)\n" };
const REFUSED: PlanLintChildResult = { status: 2, signal: null, stdout: "### rmd lint-plan: plan did not load\n", stderr: "" };

async function lint(t: TestContext, results: PlanLintChildResult[], signal?: AbortSignal, onRun?: (n: number) => void) {
  const { dir } = ownedFixtureDir(t, "plan-lint-retry");
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(dir, "plan", "tasks.yaml"), "[]\n");
  const rows: Record<string, unknown>[] = [];
  let runs = 0;
  const outcome = await lintPlanForReview(dir, () => "a".repeat(40), async () => {
    const result = results[runs++];
    onRun?.(runs);
    assert.ok(result, "the lint ran more often than the case allows");
    return result;
  }, { signal, log: (step, extra) => { if (step === "review.plan_lint_unreadable") rows.push(extra ?? {}); } });
  return { outcome, runs, rows };
}

test("W1-T20355 criterion 1: a lint that crashed once and then ran gives the second run's answer", async (t) => {
  const clean = await lint(t, [CRASH, CLEAN]);
  assert.equal(clean.runs, 2);
  assert.ok(clean.outcome.ran && clean.outcome.violations.length === 0);
  assert.deepEqual(clean.rows.map((row) => [row.exit_status, row.recovered]), [[2, true]]);
  assert.match(String(clean.rows[0]!.tail), /selected instance registry unavailable \(timeout\)/);

  const violation = await lint(t, [CRASH, VIOLATION]);
  assert.ok(violation.outcome.ran);
  assert.deepEqual(violation.outcome.violations, ["X-T1 [sizing] too wide"]);
});

test("W1-T20355 criterion 2: a lint that crashed twice still withholds the pass, and names the error above its stack", async (t) => {
  const { outcome, runs, rows } = await lint(t, [CRASH, CRASH]);
  assert.equal(runs, 2);
  assert.deepEqual(outcome, { ran: false,
    reason: "lint-plan exited 2 with no summary; it printed: RmdError: selected instance registry unavailable (timeout)" });
  assert.deepEqual(rows.map((row) => row.recovered), [undefined]);
});

test("W1-T20355 criterion 3: a lint that ran, refused its input, ended on a signal or was cancelled is not run again", async (t) => {
  assert.equal((await lint(t, [CLEAN])).runs, 1);
  assert.equal((await lint(t, [VIOLATION])).runs, 1);
  const refused = await lint(t, [REFUSED]);
  assert.equal(refused.runs, 1);
  assert.equal(!refused.outcome.ran && "refused" in refused.outcome, true);
  assert.equal((await lint(t, [{ ...CRASH, status: null, signal: "SIGKILL" }])).runs, 1);
  const abort = new AbortController();
  const cancelled = await lint(t, [CRASH], abort.signal, () => abort.abort());
  assert.deepEqual(cancelled.outcome, { ran: false, reason: "lint-plan aborted", aborted: true });
});
