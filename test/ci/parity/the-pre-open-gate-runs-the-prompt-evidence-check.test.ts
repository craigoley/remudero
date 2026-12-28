import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { FAST_GATE_STEPS, authorCiSplit, preflightStepLogPlan, readAuthorCiContract, runPreflightFast } from "#src/lib/ci-parity.js";
import { defaultPreflightSpawn, type PreflightSpawn } from "#src/lib/commit-message.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const JOB = "prompt-surface-gate";

test("prompt evidence criterion 1: both forms of the fast gate run the check and report its refusal", (t) => {
  const repo = gitRepo({ scope: t, kind: "prompt-evidence" });
  const promptPath = "src/lib/learnings.ts";
  mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
  writeFileSync(join(repo.dir, promptPath), 'export function renderDoctrinePreamble() { return "before"; }\n');
  repo.git("add", promptPath);
  repo.git("commit", "-m", "Seed the prompt");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, "README.md"), "An unrelated edit\n");
  repo.git("add", "README.md");
  repo.git("commit", "-m", "Edit the readme");

  const spawn: PreflightSpawn = (file, args, opts) => {
    if (file === "npm" && args.join(" ") === `run --silent ${JOB}`) {
      return defaultPreflightSpawn(file, [...args, "--", "--worktree-path", repo.dir], {
        ...opts,
        env: { ...opts?.env, GITHUB_BASE_REF: "" },
      });
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  // Suppress the unrelated rule-suite shadow scan while running the same fast-step dispatch.
  const runFast = (light: boolean) => runPreflightFast(REPO_ROOT, { light, spawn, now: () => 0, commandsOnly: true });

  for (const light of [false, true]) {
    const flags = light ? ["--fast", "--light"] : ["--fast"];
    assert.ok(preflightStepLogPlan(flags, true).fastJobs.includes(JOB), flags.join(" "));
    const result = runFast(light);
    assert.equal(result.ok, true);
    assert.equal(result.steps.find(({ name }) => name === JOB)?.ok, true);
  }

  writeFileSync(join(repo.dir, promptPath), 'export function renderDoctrinePreamble() { return "after"; }\n');
  repo.git("commit", "-am", "Edit the prompt without evidence");
  for (const light of [false, true]) {
    const result = runFast(light);
    assert.equal(result.ok, false);
    const failures = result.steps.filter(({ ok }) => !ok);
    assert.deepEqual(failures.map(({ name }) => name), [JOB]);
    assert.match(failures[0]!.detail, /^prompt-surface-gate: FAIL — npm run --silent prompt-surface-gate/);
    assert.match(failures[0]!.detail, /prompt surface touched without evidence: src\/lib\/learnings\.ts:renderDoctrinePreamble/);
  }
});

test("prompt evidence criterion 2: the author split leaves the check to hosted CI", () => {
  const split = authorCiSplit(readAuthorCiContract(REPO_ROOT));
  assert.deepEqual(split.leftToCi.find(({ job }) => job === JOB), { job: JOB, ciJob: "commitlint", ciCheck: JOB });
  assert.ok(split.staticSteps.every(({ job }) => job !== JOB));
});

test("prompt evidence criterion 3: every other fast-gate step is unchanged", () => {
  const promptIndex = FAST_GATE_STEPS.findIndex(({ job }) => job === JOB);
  assert.equal(FAST_GATE_STEPS[promptIndex - 1]?.job, "source-size");
  const otherSteps = FAST_GATE_STEPS.filter((_, index) => index !== promptIndex);
  assert.deepEqual(otherSteps.map(({ job, script, ciJob, ciCheck, runner }) =>
    [job, script, ciJob, ciCheck, runner]), [
    ["rule-checks", "rule-checks:population", "commitlint", "rule-checks", "rule-checks"],
    ["cli-reference", "cli-reference:check", undefined, undefined, undefined],
    ["claims", "claims", "commitlint", "claims", undefined],
    ["learnings-budget-ratchet", "learnings-budget-ratchet", "commitlint", "learnings-budget-ratchet", undefined],
    ["jscpd", "jscpd", "commitlint", "jscpd-gate", undefined],
    ["comment-load-ratchet", "comment-load-signal", "commitlint", "comment-load-ratchet", undefined],
    ["depcruise", "depcruise", "commitlint", "depcruise", undefined],
    ["api-client-drift", "api-client:check", "commitlint", "api-client-drift", undefined],
    ["no-hand-rolled-fetch", "no-hand-rolled-fetch:check", "commitlint", "no-hand-rolled-fetch", undefined],
    ["source-size", "source-size-signal", "commitlint", "source-size", undefined],
    ["lint-plan", "lint-plan:fast", "commitlint", "lint-plan", undefined],
    ["self-path-proof", "census:self-path-proof", undefined, undefined, undefined],
    ["bound-kind-census", "census:bound-kind", "commitlint", "rule-checks", undefined],
    ["ledger-literal-census", "census:ledger-literal", "commitlint", "rule-checks", undefined],
    ["catch-erasure-census", "census:catch-erasure", "commitlint", "rule-checks", undefined],
    ["negative-reachability-census", "census:negative-reachability", "commitlint", "rule-checks", undefined],
    ["authority-census", "census:authority", "commitlint", "rule-checks", undefined],
    ["no-shallowing-census", "census:no-shallowing", "commitlint", "rule-checks", undefined],
    ["no-draft-pr-census", "census:no-draft-pr", "commitlint", "rule-checks", undefined],
    ["enforcement-data-carveout-census", "census:enforcement-data-carveout", "commitlint", "rule-checks", undefined],
    ["worker-branch-shape", "worker-branch-shape:check", undefined, undefined, undefined],
    ["census-precheck", "census-precheck", undefined, undefined, "census-precheck"],
  ]);
});
