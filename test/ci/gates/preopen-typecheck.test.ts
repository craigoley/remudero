import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CENSUS_COUNTS_STEP_JOB } from "#src/lib/ci-parity.js";
import { typecheckStep } from "#src/lib/commit-message.js";
import { preopenGateLedgerFields, renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TYPECHECK_HEADER = "typecheck: FAIL — tsc -p tsconfig.json --noEmit";
const EMITTER_FAILURE = { name: "emitter-checks", ok: false, detail: "emitter-checks: FAIL — an event has no emitter" };

const cacheError = (path: string) => `error TS5033: Could not write file '${path}': open ${path}: permission denied.`;

async function replay(t: TestContext, options: {
  extraFailure?: boolean;
  source?: string;
  originalError?: (buildInfo: string) => string;
  cacheIsDirectory?: boolean;
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "rmd-preopen-typecheck-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".git"));
  mkdirSync(join(cwd, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules", ".bin", "tsc"), join(cwd, "node_modules", ".bin", "tsc"));
  writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { types: [] }, files: ["source.ts"] }));
  writeFileSync(join(cwd, "source.ts"), options.source ?? "export const value: string = 'ok';\n");
  // #10645 records TS5033 on a linked checkout's gitdir build info. Rebase its path onto the fixture.
  const buildInfo = join(cwd, ".git", "rmd-typecheck.tsbuildinfo");
  let typecheck = { name: "typecheck", ok: false, detail: `${TYPECHECK_HEADER}\n${(options.originalError ?? cacheError)(buildInfo)}` };
  if (options.cacheIsDirectory) {
    mkdirSync(buildInfo);
    typecheck = typecheckStep(cwd);
    assert.equal(typecheck.ok, false);
    assert.match(typecheck.detail, /error TS5033: Could not write file .*: (?:EISDIR: |.*: )?is a directory/);
  }
  const steps = [typecheck, ...(options.extraFailure ? [EMITTER_FAILURE] : [])];
  const runner = join(cwd, "replay.mjs");
  const calls = join(cwd, "calls.txt");
  writeFileSync(runner, `
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [command, ...args] = process.argv.slice(2);
const summary = args.indexOf("--summary-file");
if (summary === -1) {
  appendFileSync(${JSON.stringify(calls)}, "typecheck\\n");
  const child = spawnSync(command, args, { stdio: "inherit" });
  process.exit(child.status ?? 1);
}
appendFileSync(${JSON.stringify(calls)}, "preflight\\n");
const steps = ${JSON.stringify(steps)};
writeFileSync(args[summary + 1], JSON.stringify({ finishedAt: new Date().toISOString(), steps }));
writeFileSync(args[args.indexOf("--step-log") + 1], [
  { plan: { phases: ["default", "fast"], fast_jobs: ["lint"] } },
  { phase: "default", ok: false, failed: steps.map(step => step.name) },
  { job: "lint", ok: true },
  { job: ${JSON.stringify(CENSUS_COUNTS_STEP_JOB)}, ok: true },
].map(record => JSON.stringify(record)).join("\\n"));
process.exit(1);
`);

  let home = "";
  const result = await runPreopenGate(cwd, {
    log: () => {},
    contain: (input) => {
      home = input.home;
      return { mode: "sandboxed", file: process.execPath, argv: [runner] };
    },
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  assert.equal(existsSync(home), false, "the gate removed its private compiler cache");
  assert.equal(existsSync(buildInfo), options.cacheIsDirectory === true, "the recheck left the original cache path alone");
  return { result, calls: readFileSync(calls, "utf8").trimEnd().split("\n") };
}

test("W1-T19389: preopen:typecheck is prevented, not retried", async (t) => {
  const { result, calls } = await replay(t);
  assert.equal(result.kind, "pass");
  assert.equal(preopenGateLedgerFields(result).typecheck_recovered, true);
  assert.equal(preopenGateLedgerFields(result).light_result, "pass");
  assert.deepEqual(calls, ["preflight", "typecheck"], "only the compiler runs again before the worker can be resumed");
});

test("W1-T19389: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const { result } = await replay(t, { extraFailure: true });
  assert.equal(result.kind, "fail");
  assert.equal(preopenGateLedgerFields(result).typecheck_recovered, true);
  assert.deepEqual(result.failedSteps, [EMITTER_FAILURE.name]);
  const prompt = renderPreopenGatePrompt(result.failedSteps, true, result.failedDetail);
  assert.ok(prompt.includes(EMITTER_FAILURE.detail));
  assert.doesNotMatch(prompt, /TS5033/);
});

test("W1-T19458: preopen:typecheck is prevented, not retried", async (t) => {
  const { result, calls } = await replay(t, { cacheIsDirectory: true });
  assert.equal(result.kind, "pass");
  assert.equal(preopenGateLedgerFields(result).typecheck_recovered, true);
  assert.equal(preopenGateLedgerFields(result).light_result, "pass");
  assert.deepEqual(calls, ["preflight", "typecheck"]);
});

test("W1-T19458: a failure the remedy does not heal still goes back to the worker", async (t) => {
  // #24818 passed a callback with a possibly synchronous return to assert.rejects.
  const { result, calls } = await replay(t, { source: `
declare function rejects(callback: () => Promise<unknown>): Promise<void>;
declare function create(): string | Promise<string>;
void rejects(() => create());
` });
  assert.equal(result.kind, "fail");
  assert.deepEqual(result.failedSteps, ["typecheck"]);
  assert.equal(result.typecheckRecovered, undefined);
  assert.match(result.failedDetail?.typecheck ?? "", /TS5033/);
  const prompt = renderPreopenGatePrompt(result.failedSteps, true, result.failedDetail);
  assert.match(prompt, /source\.ts\(4,.*\): error TS2322/);
  assert.deepEqual(calls, ["preflight", "typecheck"]);
});

test("a source diagnostic beside a cache error goes straight back to the worker", async (t) => {
  const diagnostic = "source.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.";
  const { result, calls } = await replay(t, { originalError: (path) => `${diagnostic}\n${cacheError(path)}` });
  assert.equal(result.kind, "fail");
  assert.deepEqual(result.failedSteps, ["typecheck"]);
  assert.match(result.failedDetail?.typecheck ?? "", /TS2322/);
  assert.deepEqual(calls, ["preflight"]);
});

test("a write error outside the worktree's typecheck cache goes straight back to the worker", async (t) => {
  const { result, calls } = await replay(t, { originalError: (path) => cacheError(`${path}.other.tsbuildinfo`) });
  assert.equal(result.kind, "fail");
  assert.deepEqual(result.failedSteps, ["typecheck"]);
  assert.deepEqual(calls, ["preflight"]);
});
