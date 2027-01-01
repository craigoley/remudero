import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { commitlintStep, defaultPreflightSpawn, emitterChecksStep } from "#src/lib/commit-message.js";
import { readGateSummary, renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The subject of the original head of PR #25878.
const RECORDED = "docs(plan): P77 names the landed pinsThatAdmit remedy and stays open";
const TASK_TRAILER = "Remudero-Task: W1-T20422";

async function replay(t: TestContext, subject: string, body: string, emitterOnly: boolean) {
  const { dir, git } = gitRepo({ scope: t, kind: "preopen-emitter-checks" });
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("commit", "--allow-empty", "-m", subject, "-m", body);
  const before = git("rev-parse", "HEAD");
  const checks: string[][] = [];
  const result = await runPreopenGate(dir, {
    runGate: async (cwd) => {
      const steps = [emitterChecksStep(cwd)];
      if (!emitterOnly) {
        steps.unshift(commitlintStep(cwd, undefined, (file, args, opts) => defaultPreflightSpawn(
          file, args.map((arg) => arg.startsWith(`${cwd}/`) ? join(REPO_ROOT, arg.slice(cwd.length + 1)) : arg), opts,
        )));
      }
      const snapshot = JSON.stringify({ steps, finishedAt: new Date().toISOString() });
      const summary = readGateSummary("/fixture/summary.json", 0, () => snapshot);
      assert.ok("failedSteps" in summary);
      checks.push(summary.failedSteps);
      return { exitCode: steps.every((step) => step.ok) ? 0 : 1, summary };
    },
    scanProcfsWrites: () => [],
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
  });
  return { result, checks, before, git };
}

test("W1-T20462: preopen:emitter-checks is prevented, not retried", async (t) => {
  const { result, checks, before, git } = await replay(t, RECORDED, TASK_TRAILER, true);
  assert.equal(result.kind, "pass", JSON.stringify(result));
  assert.deepEqual(checks, [["emitter-checks"], []]);
  assert.equal(result.reworded, 1);
  assert.equal(git("show", "-s", "--format=%B"), `${RECORDED.replace("P77", "p77")}\n\n${TASK_TRAILER}`);
  assert.equal(git("diff", before, "HEAD"), "");
});

test("emitter subject case can fail while the installed commitlint passes", async (t) => {
  const { result, checks, git } = await replay(t, 'fix: "FOO" fails', TASK_TRAILER, false);
  assert.equal(result.kind, "pass", JSON.stringify(result));
  assert.deepEqual(checks, [["emitter-checks"], []]);
  assert.equal(git("show", "-s", "--format=%s"), 'fix: "foo" fails');
});

test("W1-T20462: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const body = `${"word ".repeat(30).trimEnd()}\n\n${TASK_TRAILER}`;
  const { result, checks, git } = await replay(t, RECORDED, body, true);
  assert.equal(result.kind, "fail");
  assert.equal(result.reworded, 1);
  assert.deepEqual(checks, [["emitter-checks"], ["emitter-checks"]]);
  assert.deepEqual(result.failedSteps, ["emitter-checks"]);
  const prompt = renderPreopenGatePrompt(result.failedSteps, true, result.failedDetail);
  assert.match(prompt, /body-max-line-length/);
  assert.doesNotMatch(prompt, /subject-case/);
  assert.equal(git("show", "-s", "--format=%b"), body);
});
