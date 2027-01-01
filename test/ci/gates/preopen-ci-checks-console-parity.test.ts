import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const STEP = "ci-checks:console-parity";
const RECORDED = `${STEP}: FAIL — predicts CI: ci.yml "commitlint" job, "Console-parity ratchet" step (npm run --silent console-parity)`;
const OTHER = { name: "emitter-checks", ok: false, detail: "an event has no emitter" };

async function replay(t: TestContext, options: { baseline?: boolean; otherFailure?: boolean; ciPhase?: boolean; initialDetail?: string } = {}) {
  const { dir } = ownedFixtureDir(t, "rmd-preopen-parity-");
  for (const path of ["scripts/lib", "src", "test/helpers"]) mkdirSync(join(dir, path), { recursive: true });
  for (const path of ["scripts/lib/argv.mjs", "scripts/console-parity-ratchet.mjs"]) {
    copyFileSync(join(REPO_ROOT, path), join(dir, path));
  }
  // #26053 had this verb, rationale and baseline row on f3da994231.
  const ratchet = join(dir, "scripts/console-parity-ratchet.mjs");
  writeFileSync(ratchet, readFileSync(ratchet, "utf8").replace("export const CLI_ONLY = {", `export const CLI_ONLY = {
  "rebuild-credit": "Verifies a merged PR in the checkout's repository before writing manual completion to the configured instance ledger from the operator shell.",`));
  writeFileSync(join(dir, "scripts/console-parity-baseline.json"), JSON.stringify({
    uncoveredVerbs: options.baseline === false ? [] : ["rebuild-credit"],
  }));
  writeFileSync(join(dir, "src/run-task.ts"), 'export const COMMANDS = [{ name: "rebuild-credit" }];\n');
  writeFileSync(join(dir, "test/helpers/declared-routes.ts"), 'export const declaredConsoleRoutes = () => [{ method: "GET", path: "/v1/status" }];\n');
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", scripts: {
    "console-parity": "node scripts/console-parity-ratchet.mjs",
  } }));
  const runner = join(dir, "replay.mjs");
  const invocations = join(dir, "invocations");
  writeFileSync(runner, `
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [command, ...args] = process.argv.slice(2);
const summary = args.indexOf("--summary-file");
if (summary === -1) {
  appendFileSync(${JSON.stringify(invocations)}, [command, ...args].join(" ") + "\\n");
  const check = spawnSync(command, args, { stdio: "inherit" });
  process.exit(check.status ?? 1);
}
const steps = ${JSON.stringify([{ name: STEP, ok: false, detail: options.initialDetail ?? RECORDED }, ...(options.otherFailure ? [OTHER] : [])])};
writeFileSync(args[summary + 1], JSON.stringify({ finishedAt: new Date().toISOString(), steps }));
writeFileSync(args[args.indexOf("--step-log") + 1], [
  { plan: { phases: ["default", "fast", "ci-checks", "fast-coverage"], fast_jobs: ["lint"] } },
  { phase: "default", ok: true },
  ...(${options.ciPhase !== false} ? [{ phase: "ci-checks", ok: false, failed: steps.map(step => step.name) }] : []),
  { phase: "fast-coverage", ok: true },
  { job: "lint", ok: true },
  { job: "census-precheck:counts", ok: true },
].map(record => JSON.stringify(record)).join("\\n"));
process.exit(1);
`);
  const result = await runPreopenGate(dir, {
    log: () => {},
    contain: () => ({ mode: "sandboxed", file: process.execPath, argv: [runner] }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  return { result, invocations };
}

test("W1-T20584: preopen:ci-checks-console-parity is prevented, not retried", async (t) => {
  const { result, invocations } = await replay(t);
  assert.equal(result.kind, "pass", JSON.stringify(result));
  assert.equal(readFileSync(invocations, "utf8"), "npm run --silent console-parity\n");
});

test("W1-T20584: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const mixed = await replay(t, { otherFailure: true });
  assert.equal(mixed.result.kind, "fail");
  assert.deepEqual(mixed.result.failedSteps, [OTHER.name]);
  assert.equal(mixed.result.failedDetail?.[OTHER.name], OTHER.detail);
  assert.match(renderPreopenGatePrompt(mixed.result.failedSteps, true, mixed.result.failedDetail), /an event has no emitter/);

  const red = await replay(t, { baseline: false });
  assert.equal(red.result.kind, "fail");
  assert.deepEqual(red.result.failedSteps, [STEP]);
  assert.equal(red.result.failedDetail?.[STEP], RECORDED);
  assert.equal(readFileSync(red.invocations, "utf8"), "npm run --silent console-parity\n");

  const reported = await replay(t, { initialDetail: [
    RECORDED,
    "console-parity: 1 COMMANDS verb(s) — 0 console-routed, 0 cli-only (stated reason), 1 unmapped.",
    "UNMAPPED — neither a console route nor a CLI_ONLY reason",
    "  rebuild-credit",
  ].join("\n") });
  assert.equal(reported.result.kind, "fail");
  assert.deepEqual(reported.result.failedSteps, [STEP]);
  assert.equal(existsSync(reported.invocations), false);

  const incomplete = await replay(t, { ciPhase: false });
  assert.equal(incomplete.result.kind, "fail");
  assert.deepEqual(incomplete.result.failedSteps, [STEP]);
});
