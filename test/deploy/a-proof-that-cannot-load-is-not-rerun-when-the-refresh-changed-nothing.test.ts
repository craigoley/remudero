import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { hashInstallInputs, installHashMarkerPath } from "#src/lib/install-hash.js";
import { execWhitelistedProofAsync, judgeReviewAsync, memoizeAsyncProofExecutor, MISSING_IMPORT_RE, parseWhitelistedProof, ProofCannotLoadError, registerReviewerCheckout,
  type ProofExecutionDeps } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { inlineJudgedTally } from "#test/helpers/judged-pool-run.js";

const MISSING_EXPORT = "SyntaxError: The requested module '../src/x.js' does not provide an export named 'added'";
const MISSING_FILE = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/checkout/src/added.js'";
const UNNAMED = "the process ran out of memory";
const cannotLoad = (cause: string) => `TAP version 13\nnot ok 1 - test/load.test.ts\n  error: ${cause}\n# tests 1\n# fail 1\n# duration_ms 12\n`;
const PASSED = "TAP version 13\n# Subtest: shared install proof\nok 1 - shared install proof\n1..1\n# tests 1\n# pass 1\n# fail 0\n# duration_ms 12\n";
type Install = "generation" | "current marker" | "stale marker" | "no marker" | "own directory";

/** A checkout whose node_modules is `install`, beside the shared root it links to. */
function checkoutOn(t: TestContext, install: Install, registered = true) {
  const parent = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}load-rerun-`));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const cwd = join(parent, "checkout"), shared = join(parent, "shared");
  for (const dir of [join(cwd, "test", "setup"), join(shared, "node_modules")]) mkdirSync(dir, { recursive: true });
  for (const root of [cwd, shared]) {
    writeFileSync(join(root, "package.json"), '{"name":"load-rerun","version":"1.0.0","type":"module"}\n');
    writeFileSync(join(root, "package-lock.json"), '{"name":"load-rerun","version":"1.0.0","lockfileVersion":3,"packages":{}}\n');
  }
  writeFileSync(join(cwd, "test", "setup", "tmp-hygiene.ts"), "");
  writeFileSync(join(cwd, "test", "load.test.ts"), 'test("shared install proof", () => {});\n');
  if (install === "generation") writeFileSync(join(shared, "ready.json"), '{"version":1,"key":"fixture"}\n');
  if (install === "current marker") writeFileSync(installHashMarkerPath(shared), hashInstallInputs(shared));
  if (install === "stale marker") writeFileSync(installHashMarkerPath(shared), "older");
  if (install === "own directory") mkdirSync(join(cwd, "node_modules"));
  else symlinkSync(join(shared, "node_modules"), join(cwd, "node_modules"), "dir");
  if (registered) registerReviewerCheckout(cwd);
  return { cwd, shared };
}

/** Run the proof with a child that prints `outputs` in turn, and report how often it ran. */
async function runProof(cwd: string, outputs: readonly string[], deps: ProofExecutionDeps = {}, duringRun = () => {}) {
  const proof = parseWhitelistedProof("unit test: shared install proof");
  assert.ok(proof);
  let runs = 0;
  const result = await execWhitelistedProofAsync(proof, cwd, 60_000, async (_command, args) => {
    const stdout = outputs[Math.min(runs++, outputs.length - 1)]!;
    duringRun();
    if (stdout === PASSED) return stdout + inlineJudgedTally(args, cwd);
    throw Object.assign(new Error("Command failed: node --test"), { status: 1, signal: null, stdout, stderr: "" });
  }, { preflightBrowsers: () => {}, ...deps }).catch((error: unknown) => error);
  return { runs, result, rerun: proof.loadRerun };
}

test("W1-T17820 criterion 1: a missing import on an unchanged shared install runs once and is still a load failure", async t => {
  for (const install of ["generation", "current marker"] as const) {
    for (const cause of [MISSING_EXPORT, MISSING_FILE]) {
      const { cwd } = checkoutOn(t, install);
      const { runs, result, rerun } = await runProof(cwd, [cannotLoad(cause)]);
      assert.equal(runs, 1, `${install}: ${cause}`);
      assert.equal(rerun, "skipped");
      assert.ok(result instanceof ProofCannotLoadError);
      assert.match(result.loadOutput ?? "", new RegExp(cause.slice(0, 20).replace(/[[\]]/g, "\\$&")));
    }
  }
});

test("W1-T17820 criterion 2: an install that changed, or that cannot be shown unchanged, still gets its second run", async t => {
  const refresh = { refreshToolchain: () => {} };
  for (const install of ["stale marker", "no marker", "own directory"] as const) {
    const { cwd } = checkoutOn(t, install);
    const { runs, result, rerun } = await runProof(cwd, [cannotLoad(MISSING_FILE), PASSED], refresh);
    assert.deepEqual({ runs, result, rerun }, { runs: 2, result: "pass", rerun: "ran" }, install);
  }
  const foreign = checkoutOn(t, "generation", false);
  assert.deepEqual(await runProof(foreign.cwd, [cannotLoad(MISSING_FILE), PASSED], refresh), { runs: 2, result: "pass", rerun: "ran" });

  // Another worker swaps the shared install while the first run is reading it.
  const swapped = checkoutOn(t, "current marker");
  const live = join(swapped.shared, "node_modules");
  let swaps = 0;
  const swap = () => {
    if (swaps++ > 0) return;
    const marker = readFileSync(installHashMarkerPath(swapped.shared), "utf8");
    renameSync(live, join(swapped.shared, "old_modules"));
    mkdirSync(live);
    writeFileSync(installHashMarkerPath(swapped.shared), marker);
  };
  assert.deepEqual(await runProof(swapped.cwd, [cannotLoad(MISSING_FILE), PASSED], refresh, swap), { runs: 2, result: "pass", rerun: "ran" });
});

test("W1-T17820 criterion 3: a load failure that names no missing import still gets its second run", async t => {
  assert.equal(MISSING_IMPORT_RE.test(MISSING_EXPORT), true);

  assert.equal(MISSING_IMPORT_RE.test(UNNAMED), false);
  const { cwd } = checkoutOn(t, "generation");
  assert.deepEqual(await runProof(cwd, [cannotLoad(UNNAMED), PASSED]), { runs: 2, result: "pass", rerun: "ran" });
});

test("W1-T17820 criterion 4: each proof run row says whether the second run was skipped", async t => {
  const { cwd } = checkoutOn(t, "generation");
  const ledger = join(cwd, "ledger.ndjson");
  const outputs = [cannotLoad(MISSING_EXPORT), cannotLoad(UNNAMED), cannotLoad(UNNAMED), cannotLoad(UNNAMED), PASSED, PASSED];
  const expectedByRun = ["skipped", "ran", "ran", undefined];
  // One review judges twice with the same executor, and its second judgement reads every proof from the first one's result.
  for (const [run, expected] of expectedByRun.entries()) {
    const executor = memoizeAsyncProofExecutor((proof, dir) => execWhitelistedProofAsync(proof, dir, 60_000, async (_command, args) => {
      const stdout = outputs.shift()!;
      if (stdout === PASSED) return stdout + inlineJudgedTally(args, cwd);
      throw Object.assign(new Error("Command failed: node --test"), { status: 1, signal: null, stdout, stderr: "" });
    }, { preflightBrowsers: () => {} }));
    for (const judgement of ["preliminary", "final"]) {
      const left = outputs.length;
      await judgeReviewAsync([{ claim: "the install is shared", proof: "unit test: shared install proof" }], {
        diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n",
        report: "the install is shared", headCheckoutDir: cwd, proofLedgerPath: ledger, sampleLoad: () => ({ load1: 1 }),
        asyncExecProof: executor,
      });
      if (judgement === "final") assert.equal(outputs.length, left, "the final judgement starts no run");
      const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(row => row.step === "review.proof_execution");
      assert.equal(rows.length, run * 2 + (judgement === "final" ? 2 : 1));
      assert.equal(rows.at(-1)?.load_rerun, expected, `run ${run}, ${judgement}`);
    }
  }
});
