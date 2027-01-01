import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CENSUS_COUNTS_STEP_JOB } from "#src/lib/ci-parity.js";
import { preopenGateLedgerFields, runPreopenGate } from "#src/lib/preopen-gate.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** PR #25878's subject: commitlint reads its capital "P77" as sentence case. */
const RECORDED = "docs(plan): P77 names the landed pinsThatAdmit remedy and stays open";
const BODY = "Remudero-Task: W1-T1";

/** A build's commits, and a gate child that runs the real commitlint over them. */
async function replay(t: TestContext, subjects: string[], options: { otherFailure?: boolean; pushed?: boolean } = {}) {
  const repo = gitRepo({ seedCommit: false, kind: "preopen-commitlint" });
  const { dir: cwd, git } = repo;
  const outside = mkdtempSync(join(tmpdir(), "rmd-preopen-commitlint-gate-"));
  t.after(() => { repo.cleanup(); rmSync(outside, { recursive: true, force: true }); });
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "--quiet", "--allow-empty", "-m", "chore: base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [i, subject] of subjects.entries()) {
    writeFileSync(join(cwd, `${i}.txt`), `${i}\n`);
    git("add", "-A");
    git("commit", "--quiet", "--author", "worker <worker@example.invalid>", "-m", subject, "-m", BODY);
  }
  if (options.pushed) git("update-ref", "refs/remotes/origin/build", "HEAD");
  const before = git("rev-parse", "HEAD");
  const originals = git("rev-list", "--reverse", "origin/main..HEAD").split("\n").map((sha) => ({
    sha,
    metadata: git("show", "-s", "--format=%T%n%P%n%an%n%ae%n%aI%n%cn%n%ce%n%cI", sha).split("\n"),
  }));

  const runner = join(outside, "gate.mjs");
  writeFileSync(runner, `
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const check = spawnSync(process.execPath, [${JSON.stringify(join(REPO_ROOT, "node_modules", ".bin", "commitlint"))},
  "--config", ${JSON.stringify(join(REPO_ROOT, "commitlint.config.mjs"))}, "--from", "origin/main", "--to", "HEAD"], { encoding: "utf8" });
const steps = [];
if (check.status !== 0) steps.push({ name: "commitlint", ok: false, detail: "commitlint: FAIL — origin/main..HEAD\\n" + check.stdout + check.stderr });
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
  const log = () => git("log", "--reverse", "--format=%an|%s|%(trailers:key=Remudero-Task,valueonly,separator=)", "origin/main..HEAD").split("\n");
  return { result, git, before, log, originals };
}

test("W1-T20458: preopen:commitlint is prevented, not retried", async (t) => {
  const { result, git, before, log, originals } = await replay(t, [RECORDED, "fix: close the gap.", "test: cover it"]);
  assert.equal(result.kind, "pass", JSON.stringify(result));
  assert.deepEqual(log(), [
    "worker|docs(plan): p77 names the landed pinsThatAdmit remedy and stays open|W1-T1",
    "worker|fix: close the gap|W1-T1",
    "worker|test: cover it|W1-T1",
  ]);
  assert.equal(git("diff", before, "HEAD"), "", "only messages changed");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(preopenGateLedgerFields(result).reworded_commits, 2);
  const rewritten = git("rev-list", "--reverse", "origin/main..HEAD").split("\n");
  assert.equal(rewritten.length, originals.length);
  for (const [index, sha] of rewritten.entries()) {
    const [tree, , authorName, authorEmail, authorDate, committerName, committerEmail, committerDate] =
      git("show", "-s", "--format=%T%n%P%n%an%n%ae%n%aI%n%cn%n%ce%n%cI", sha).split("\n");
    assert.equal(tree, originals[index]!.metadata[0], "each rewritten commit keeps its tree");
    assert.deepEqual([authorName, authorEmail, authorDate, committerName, committerEmail, committerDate],
      originals[index]!.metadata.slice(2), "rewriting subjects preserves author and committer identity");
    if (index > 0) assert.equal(git("show", "-s", "--format=%P", sha), rewritten[index - 1]);
  }
});

test("W1-T20458: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const mixed = await replay(t, [RECORDED], { otherFailure: true });
  assert.deepEqual(mixed.result.kind === "fail" && mixed.result.failedSteps, ["emitter-checks"]);
  assert.equal(mixed.result.reworded, 1, "the subject healed; the other step did not");

  const typeless = await replay(t, ["bad subject without type"]);
  assert.deepEqual(typeless.result.kind === "fail" && typeless.result.failedSteps, ["commitlint"]);
  assert.equal(typeless.git("rev-parse", "HEAD"), typeless.before);

  const pushed = await replay(t, [RECORDED], { pushed: true });
  assert.deepEqual(pushed.result.kind === "fail" && pushed.result.failedSteps, ["commitlint"]);
  assert.equal(pushed.git("rev-parse", "HEAD"), pushed.before, "a commit a remote holds is not rewritten");
});
