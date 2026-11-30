import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  asyncProofSpawnerWith, execWhitelistedProofAsync, judgeReviewAsync, registerReviewerCheckout, type AsyncProofSpawner,
} from "#src/lib/review.js";

const target = { owner: "craigoley", repo: "remudero" };
const repository = `${target.owner}/${target.repo}`;
const criterion = { claim: "the fixture passes", proof: "unit test: test/fixture.test.ts" };
const fixedTimeoutMs = 60_000;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-proof-timeout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "checkout");
  mkdirSync(join(tree, "test"), { recursive: true });
  writeFileSync(join(tree, "test", "fixture.test.ts"), "");
  registerReviewerCheckout(tree);
  const ledger = join(root, "ledger.ndjson");
  function seed(durations: number[], fields: Record<string, unknown> = {}) {
    writeFileSync(ledger, durations.map((duration, i) => JSON.stringify({
      ts: new Date(Date.now() - (durations.length - i) * 1000).toISOString(),
      step: "review.proof_execution", kind: "test", outcome: "pass",
      proof_text: criterion.proof, repository, duration_ms: duration, ...fields,
    })).join("\n") + "\n");
  }
  async function run(pressure: number | undefined, durationMs: number, budgetMs = 120_000) {
    let now = 0;
    const clock = t.mock.method(performance, "now", () => now);
    let limit: number | undefined;
    const spawn: AsyncProofSpawner = async (_command, _args, _cwd, fixed, runChild) => {
      now += 5_000; // Admission elapsed before the child was allowed to start.
      const child = async (timeoutMs: number): Promise<string> => {
        limit = timeoutMs;
        now += Math.min(durationMs, timeoutMs);
        if (durationMs > timeoutMs) throw Object.assign(new Error("fixture timed out"), { code: "ETIMEDOUT" });
        // A clean runner exit is deliberately simulated without the inline tally. Use the normal
        // nonzero-exit classifier with a completed failing case to prove the result is still graded.
        throw Object.assign(new Error("fixture failure"), {
          status: 1, stdout: "not ok 1 - the fixture\n# tests 1\n# fail 1\n# duration_ms 1\n",
        });
      };
      return runChild ? runChild(child) : child(fixed);
    };
    const verdict = await judgeReviewAsync([criterion], {
      diff: "", report: "", headCheckoutDir: tree, target,
      proofLedgerPath: ledger, proofDeadlineMs: budgetMs,
      sampleLoad: () => ({ cpuPsiSomeAvg10Pct: pressure }),
      asyncExecProof: (proof, cwd) => execWhitelistedProofAsync(proof, cwd, fixedTimeoutMs, spawn),
    }).finally(() => clock.mock.restore());
    return { limit, outcome: verdict.criteria[0]?.proof_exec };
  }
  return { tree, ledger, seed, run };
}

function lastExecution(ledger: string) {
  return readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .findLast(row => row.step === "review.proof_execution");
}

test("W1-T15022 criterion 1: 80% CPU pressure scales this proof's p90 of 20 seconds to 100 seconds", async (t) => {
  const { ledger, seed, run } = fixture(t);
  seed([...Array<number>(6).fill(90_000), 10_000, 23_000, ...Array<number>(18).fill(20_000)]);
  assert.deepEqual(await run(80, 90_000), { limit: 100_000, outcome: "executed_fail" });
  const row = lastExecution(ledger);
  assert.equal(row.proof_text, criterion.proof);
  assert.equal(row.repository, repository);
  assert.equal(row.duration_ms, 90_000);
  assert.deepEqual(row.start_load, { cpuPsiSomeAvg10Pct: 80 });
});

test("W1-T15022 criterion 2: cold or idle proofs keep the hang guard and extensions fit the remaining budget", async (t) => {
  const { seed, run } = fixture(t);
  seed([20_000], { repository: "example/other" });
  assert.deepEqual(await run(80, 90_000), { limit: fixedTimeoutMs, outcome: "inconclusive_load" });
  seed([20_000], { proof_text: "unit test: another fixture" });
  assert.deepEqual(await run(80, 90_000), { limit: fixedTimeoutMs, outcome: "inconclusive_load" });
  seed([20_000], { outcome: "error" });
  assert.deepEqual(await run(80, 90_000), { limit: fixedTimeoutMs, outcome: "inconclusive_load" });
  seed([90_000]);
  assert.deepEqual(await run(0, 90_000), { limit: fixedTimeoutMs, outcome: "inconclusive_load" });
  assert.deepEqual(await run(undefined, 90_000), { limit: fixedTimeoutMs, outcome: "inconclusive_load" });
  seed([20_000]);
  assert.deepEqual(await run(20, 90_000), { limit: fixedTimeoutMs, outcome: "inconclusive_load" });
  assert.deepEqual(await run(80, 90_000, 80_000), { limit: 75_000, outcome: "inconclusive_load" });
  assert.deepEqual(await run(100, 90_000, 80_000), { limit: 75_000, outcome: "inconclusive_load" });
  assert.deepEqual(await run(80, 90_000, 5_000), { limit: undefined, outcome: "inconclusive_load" });
});

test("the real proof child records a completed run and the pressure sampled after admission", async (t) => {
  const { tree, ledger } = fixture(t);
  const loader = join(tree, "node_modules", "tsx");
  mkdirSync(loader, { recursive: true });
  writeFileSync(join(loader, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  writeFileSync(join(loader, "index.js"), "export {};\n");
  mkdirSync(join(tree, "test", "setup"));
  writeFileSync(join(tree, "test", "setup", "tmp-hygiene.ts"), "export {};\n");
  writeFileSync(join(tree, "test", "fixture.test.ts"), `import { test } from "node:test";
    test("completed child fixture", () => {});
  `);
  let pressure = 10;
  const spawn = asyncProofSpawnerWith(async () => {
    pressure = 80;
    return { release() { pressure = 0; } };
  });
  const verdict = await judgeReviewAsync([criterion], {
    diff: "", report: "", headCheckoutDir: tree, target, proofLedgerPath: ledger,
    sampleLoad: () => ({ cpuPsiSomeAvg10Pct: pressure }),
    asyncExecProof: (proof, cwd) => execWhitelistedProofAsync(proof, cwd, fixedTimeoutMs, spawn),
  });
  assert.equal(verdict.criteria[0]?.proof_exec, "executed_pass", verdict.criteria[0]?.reason);
  const row = lastExecution(ledger);
  assert.deepEqual(row.start_load, { cpuPsiSomeAvg10Pct: 80 });
  assert.ok(row.duration_ms > 0);
});
