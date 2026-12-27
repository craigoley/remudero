import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CENSUS_COUNTS_STEP_JOB, FAST_GATE_STEPS, runPreflightFast } from "#src/lib/ci-parity.js";
import { defaultPreflightSpawn } from "#src/lib/commit-message.js";
import { renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { recordWorktreeBase } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OTHER_STEP = { name: "emitter-checks", ok: false, detail: "emitter-checks: FAIL — an event has no emitter" };

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function invalidTask(id: string): string {
  return `- id: ${id}
  title: "lint fixture"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  priority: 1
  risk: low
  status: queued
  attempts: 0
  budget_usd: 1
  origin: "test-fixture:preopen-lint"
  files: [docs/task.md]
  design: "NO-INVARIANTS: this fixture record has no preserved behavior"
  acceptance:
    - claim: "the proof is outside the declared files"
      proof: "unit test: test/absent.test.ts"
`;
}

async function replay(t: TestContext, options: { otherFailure?: boolean; changedTask?: boolean; unavailableCut?: boolean } = {}) {
  const repo = gitRepo({ scope: t });
  const root = ownedFixtureDir(t, "rmd-preopen-lint-plan-").dir;
  put(repo.dir, "package.json", JSON.stringify({ name: "remudero", scripts: {
    "lint-plan:fast": "node --import tsx scripts/lint-plan-offline.mjs --base origin/main --merge-base",
  } }));
  put(repo.dir, "plan/tasks.yaml", "[]\n");
  put(repo.dir, "docs/task.md", "Fixture\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "old main");
  const stale = repo.git("rev-parse", "HEAD");
  // Replay the stale comparison recorded in doctrine/plan-and-task-hygiene/host-worktrees-arrive-linked.md.
  put(repo.dir, "plan/tasks.d/ZZ-T1-inherited.yaml", invalidTask("ZZ-T1"));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "new main");
  const base = repo.git("rev-parse", "HEAD");
  const work = repo.addWorktree(join(root, "work"), "build", base);
  repo.git("update-ref", "refs/remotes/origin/main", stale);
  recordWorktreeBase(work.dir, options.unavailableCut ? "f".repeat(40) : base, work.git("rev-parse", "--absolute-git-dir"));
  put(work.dir, "docs/task.md", "Worker edit\n");
  if (options.changedTask) put(work.dir, "plan/tasks.d/ZZ-T2-authored.yaml", invalidTask("ZZ-T2"));
  work.git("add", "-A");
  work.git("commit", "-qm", "worker edit");
  mkdirSync(join(work.dir, "node_modules"));
  symlinkSync(join(REPO_ROOT, "node_modules", "tsx"), join(work.dir, "node_modules", "tsx"));
  symlinkSync(join(REPO_ROOT, "scripts"), join(work.dir, "scripts"));

  const ran = runPreflightFast(work.dir, {
    steps: FAST_GATE_STEPS.filter(({ job }) => job === "lint-plan"),
    spawn: (_file, _args, opts) => defaultPreflightSpawn(process.execPath,
      ["--import", "tsx", "scripts/lint-plan-offline.mjs", "--base", "origin/main", "--merge-base"], opts),
  });
  const lint = ran.steps[0]!;
  assert.equal(lint.ok, false);
  assert.match(lint.detail!, /✗ ZZ-T1: \d+ violation/);
  assert.ok(lint.detail!.includes(`vs origin/main at merge-base ${stale.slice(0, 12)}`));
  const steps = [lint, ...(options.otherFailure ? [OTHER_STEP] : [])];
  const runner = join(root, "replay.mjs");
  const invocations = join(root, "invocations");
  writeFileSync(runner, `
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [command, ...args] = process.argv.slice(2);
const summary = args.indexOf("--summary-file");
if (summary === -1) {
  appendFileSync(${JSON.stringify(invocations)}, args.at(-1) + "\\n");
  process.exit(spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
}
const steps = ${JSON.stringify(steps)};
writeFileSync(args[summary + 1], JSON.stringify({ finishedAt: new Date().toISOString(), steps }));
writeFileSync(args[args.indexOf("--step-log") + 1], [
  { plan: { phases: ["default", "fast"], fast_jobs: steps.map(step => step.name) } },
  { phase: "default", ok: true },
  ...steps.map(step => ({ job: step.name, ok: false })),
  { job: ${JSON.stringify(CENSUS_COUNTS_STEP_JOB)}, ok: true },
].map(record => JSON.stringify(record)).join("\\n"));
process.exit(1);
`);
  const result = await runPreopenGate(work.dir, {
    log: () => {},
    contain: () => ({ mode: "sandboxed", file: process.execPath, argv: [runner] }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  assert.equal(work.git("rev-parse", "origin/main"), stale);
  return { result, base, invocations };
}

test("W1-T19404: preopen:lint-plan is prevented, not retried", async (t) => {
  const { result, base, invocations } = await replay(t);
  assert.equal(result.kind, "pass");
  assert.equal(result.light && "result" in result.light && result.light.result, "pass");
  assert.equal(readFileSync(invocations, "utf8"), `${base}\n`);
});

test("W1-T19404: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const { result } = await replay(t, { otherFailure: true });
  assert.equal(result.kind, "fail");
  assert.deepEqual(result.failedSteps, [OTHER_STEP.name]);
  const prompt = renderPreopenGatePrompt(result.failedSteps, true, result.failedDetail);
  assert.ok(prompt.includes(OTHER_STEP.detail));
  assert.doesNotMatch(prompt, /ZZ-T1/);
});

test("a worker-authored plan violation still fails the recheck on the recorded cut", async (t) => {
  const { result, base, invocations } = await replay(t, { changedTask: true });
  assert.equal(result.kind, "fail");
  assert.deepEqual(result.failedSteps, ["lint-plan"]);
  assert.match(result.failedDetail?.["lint-plan"] ?? "", /✗ ZZ-T2: \d+ violation/);
  assert.equal(readFileSync(invocations, "utf8"), `${base}\n`);
});

test("an unavailable recorded cut leaves the original plan lint failure in force", async (t) => {
  const { result } = await replay(t, { unavailableCut: true });
  assert.equal(result.kind, "fail");
  assert.deepEqual(result.failedSteps, ["lint-plan"]);
  assert.match(result.failedDetail?.["lint-plan"] ?? "", /✗ ZZ-T1: \d+ violation/);
});
