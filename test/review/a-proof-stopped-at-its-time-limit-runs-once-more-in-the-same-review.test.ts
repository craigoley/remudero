import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  asyncProofSpawnerWith, execWhitelistedProofAsync, judgeReviewAsync, memoizeAsyncProofExecutor, registerReviewerCheckout,
  type AsyncProofSpawner,
} from "#src/lib/review.js";

const target = { owner: "craigoley", repo: "remudero" };
const criterion = { claim: "the fixture passes", proof: "unit test: test/fixture.test.ts" };
const fixedLimitMs = 60_000;

/** A checkout whose one real test passes, and a review of it whose first `stops` runs are killed at their limit. */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-proof-rerun-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = (name: string, files: Record<string, string>): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, name, path, ".."), { recursive: true });
      writeFileSync(join(root, name, path), text);
    }
    registerReviewerCheckout(join(root, name));
    return join(root, name);
  };
  const files = {
    "node_modules/tsx/package.json": JSON.stringify({ type: "module", exports: "./index.js" }),
    "node_modules/tsx/index.js": "export {};\n",
    "test/setup/tmp-hygiene.ts": "export {};\n",
    "test/fixture.test.ts": `import { test } from "node:test";\ntest("completed child fixture", () => {});\n`,
  };
  const head = checkout("head", files);
  const ledger = join(root, "ledger.ndjson");
  const review = (opts: { stops: number; pressure: number | undefined; budgetMs?: number; base?: boolean }) => {
    const limits: Array<{ cwd: string; limitMs: number }> = [];
    let stops = opts.stops;
    let now = 0;
    const real = asyncProofSpawnerWith(async () => ({ release() {} }));
    const base = opts.base === true ? checkout("base", files) : undefined;
    const spawn: AsyncProofSpawner = async (command, args, cwd, fixed, runChild, signal) => {
      if (opts.base === true && cwd === head) return real(command, args, cwd, fixed, runChild, signal);
      if (stops-- <= 0) {
        return real(command, args, cwd, fixed, runChild && (async (start) => runChild((limitMs) => {
          limits.push({ cwd, limitMs });
          return start(limitMs);
        })), signal);
      }
      return runChild!(async (limitMs) => {
        limits.push({ cwd, limitMs });
        now += limitMs;
        throw Object.assign(new Error("Command failed: fixture"), { killed: true, signal: "SIGKILL" });
      });
    };
    const memo = memoizeAsyncProofExecutor((proof, cwd) => execWhitelistedProofAsync(proof, cwd, fixedLimitMs, spawn));
    const judge = async () => {
      const clock = t.mock.method(performance, "now", () => now);
      const verdict = await judgeReviewAsync([criterion], {
        diff: "", report: "", headCheckoutDir: head, baseCheckoutDir: base, baseIsCheckout: base !== undefined, target, proofLedgerPath: ledger,
        proofDeadlineMs: opts.budgetMs ?? 2_520_000, sampleLoad: () => ({ cpuPsiSomeAvg10Pct: opts.pressure }), asyncExecProof: memo,
      }).finally(() => clock.mock.restore());
      return verdict.criteria[0]!;
    };
    return { limits, judge };
  };
  const rows = () => !existsSync(ledger) ? [] : readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((row) => row.step === "review.proof_execution");
  return { head, review, rows };
}

test("W1-T18435 criterion 1: a proof stopped at its time limit on a busy host runs once more, longer, and its pass counts", async (t) => {
  const { head, review, rows } = fixture(t);
  const { limits, judge } = review({ stops: 1, pressure: 75 });
  const first = await judge();
  assert.equal(first.proof_exec, "executed_pass", first.reason);
  assert.deepEqual(limits, [{ cwd: head, limitMs: 60_000 }, { cwd: head, limitMs: 240_000 }]);
  assert.deepEqual(rows().map((row) => [row.outcome, row.rerun_after_limit_ms]), [["error", undefined], ["pass", 60_000]]);
  const again = await judge();
  assert.equal(again.proof_exec, "executed_pass", "a later judgement of the same review reads the longer run's result");
  assert.equal(limits.length, 2, "and starts no run of its own");
});

test("W1-T18435 criterion 2: invariant:a-hang-still-stops — a proof that stops at the longer limit too is not run again", async (t) => {
  const { review, rows } = fixture(t);
  const { limits, judge } = review({ stops: 9, pressure: 75 });
  assert.equal((await judge()).proof_exec, "inconclusive_load");
  assert.equal((await judge()).proof_exec, "inconclusive_load");
  assert.deepEqual(limits.map((run) => run.limitMs), [60_000, 240_000]);
  assert.deepEqual(rows().slice(0, 2).map((row) => row.rerun_after_limit_ms), [undefined, 60_000]);
});

test("W1-T18435 criterion 3: a quiet host, too little time left, or a stop on main's tree gets no second run", async (t) => {
  const { review } = fixture(t);
  for (const pressure of [0, undefined]) {
    const quiet = review({ stops: 9, pressure });
    assert.equal((await quiet.judge()).proof_exec, "inconclusive_load");
    assert.equal(quiet.limits.length, 1, `pressure ${pressure}`);
  }
  const late = review({ stops: 9, pressure: 75, budgetMs: 119_000 });
  assert.equal((await late.judge()).proof_exec, "inconclusive_load");
  assert.equal(late.limits.length, 1, "59 seconds are left, which is no longer than the first run had");
  const base = review({ stops: 9, pressure: 75, base: true });
  assert.equal((await base.judge()).proof_exec, "executed_pass");
  assert.equal(base.limits.length, 1, "main's tree is not asked twice");
});
