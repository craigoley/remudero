import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CENSUS_COUNTS_STEP_JOB } from "#src/lib/ci-parity.js";
import { preopenGateLedgerFields, runPreopenGate } from "#src/lib/preopen-gate.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CLIENT = "packages/api-client/src/schema.d.ts";
const SPEC = `openapi: 3.1.0
components:
  schemas:
    Added: { type: object, properties: { id: { type: string } } }
`;

/** PR #25764's round: the daemon contract changed and the committed client did not. The gate child runs the real check. */
async function replay(t: TestContext, options: { otherFailure?: boolean; contractBreak?: boolean; spec?: string } = {}) {
  const repo = gitRepo({ seedCommit: false, kind: "preopen-api-client" });
  const { dir: cwd, git } = repo;
  const outside = mkdtempSync(join(tmpdir(), "rmd-preopen-api-client-gate-"));
  t.after(() => { repo.cleanup(); rmSync(outside, { recursive: true, force: true }); });
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(cwd, "openapi"));
  mkdirSync(join(cwd, "packages", "api-client", "src"), { recursive: true });
  writeFileSync(join(cwd, CLIENT), "// the client of the old contract\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(cwd, "openapi", "daemon.yaml"), options.spec ?? SPEC);
  git("add", "-A");
  git("commit", "--quiet", "-m", "change the contract");
  const before = git("rev-parse", "HEAD");

  const runner = join(outside, "gate.mjs");
  writeFileSync(runner, `
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const check = spawnSync(process.execPath, [${JSON.stringify(join(REPO_ROOT, "scripts", "generate-api-client.mjs"))}, "--check"], { encoding: "utf8" });
const steps = [];
if (check.status !== 0 || ${options.contractBreak === true}) steps.push({ name: "api-client-drift", ok: false,
  detail: "api-client-drift: FAIL — npm run --silent api-client:check\\n" + (check.status !== 0 ? check.stderr : "contract-compat-check: a published call would break") });
if (${options.otherFailure === true}) steps.push({ name: "emitter-checks", ok: false, detail: "emitter-checks: FAIL — an event has no emitter" });
writeFileSync(args[args.indexOf("--summary-file") + 1], JSON.stringify({ finishedAt: new Date().toISOString(), steps }));
writeFileSync(args[args.indexOf("--step-log") + 1], [
  { plan: { phases: ["default", "fast"], fast_jobs: ["lint"] } },
  { phase: "default", ok: steps.length === 0, failed: steps.map((step) => step.name) },
  { job: "lint", ok: true },
  { job: ${JSON.stringify(CENSUS_COUNTS_STEP_JOB)}, ok: true },
].map((record) => JSON.stringify(record)).join("\\n"));
process.exit(steps.length === 0 ? 0 : 1);
`);
  const result = await runPreopenGate(cwd, {
    log: () => {},
    contain: () => ({ mode: "sandboxed", file: process.execPath, argv: [runner] }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  return { result, git, before, client: readFileSync(join(cwd, CLIENT), "utf8") };
}

test("W1-T20311: preopen:api-client-drift is prevented, not retried", async (t) => {
  const { result, git, before, client } = await replay(t);
  assert.equal(result.kind, "pass");
  assert.match(client, /Added: \{/);
  assert.equal(git("status", "--porcelain"), "", "the regenerated client is committed, so the push holds it");
  assert.equal(git("rev-parse", "HEAD~1"), before);
  assert.equal(git("diff", "--name-only", before, "HEAD"), CLIENT);
  assert.deepEqual(preopenGateLedgerFields(result).regenerated_artifacts, [CLIENT]);
});

test("W1-T20311: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const mixed = await replay(t, { otherFailure: true });
  assert.equal(mixed.result.kind, "fail");
  assert.deepEqual(mixed.result.kind === "fail" && mixed.result.failedSteps, ["emitter-checks"]);

  const contract = await replay(t, { contractBreak: true });
  assert.deepEqual(contract.result.kind === "fail" && contract.result.failedSteps, ["api-client-drift"]);
  assert.deepEqual(contract.result.regenerated, [CLIENT], "the stale half healed; the contract half did not");

  const unreadable = await replay(t, { spec: "components:\n  schemas:\n    Bad: { type: mystery }\n" });
  assert.deepEqual(unreadable.result.kind === "fail" && unreadable.result.failedSteps, ["api-client-drift"]);
  assert.equal(unreadable.git("rev-parse", "HEAD"), unreadable.before, "nothing was committed");
});
