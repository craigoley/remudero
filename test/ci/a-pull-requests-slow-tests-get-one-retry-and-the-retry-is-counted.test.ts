/**
 * A PULL REQUEST'S SLOW TESTS GET THE SAME ONE RETRY AS EVERY OTHER TEST LANE, AND THE RETRY IS COUNTED.
 *
 * The fast shards, the coverage shards and main's own slow lane each re-run a failed test file once. A pull request's
 * slow lane did not, so one unlucky slow test cost a whole new CI run. A retry must never hide a flaky test, so the
 * lane also uploads its retry lines for `flake-retry-aggregate`, as the other lanes do.
 *
 * The step's real body runs in Actions' own shell, with a stub `npm` and `node` in place of the test runner.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { name?: string; if?: string; run?: string; with?: Record<string, unknown> };
const ci = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as {
  jobs: Record<string, { needs?: string[]; steps: Step[] }>;
};
const slowSteps = ci.jobs["test-slow-shard"]!.steps;
const runSlow = slowSteps.find((step) => step.name?.startsWith("Run the slow tier"))!.run!;
const RETRY_LINE = "FLAKE-RETRY: first attempt failed — a slow test";

/** Runs the slow-tier step for one lane, with a test runner that prints `output` and exits `status`. */
function runLane(t: TestContext, lane: "TEST_ONLY" | "PUSH", output: string, status: number) {
  const { dir } = ownedFixtureDir(t, "slow-lane-retry");
  mkdirSync(join(dir, "bin"));
  for (const bin of ["npm", "node"]) {
    const path = join(dir, "bin", bin);
    writeFileSync(path, `#!/usr/bin/env bash\necho "${bin} $*" >> "${join(dir, "calls.log")}"\ncat "${join(dir, "output.txt")}"\nexit ${status}\n`);
    chmodSync(path, 0o755);
  }
  writeFileSync(join(dir, "output.txt"), output);
  const body = runSlow.replaceAll("${{ matrix.shard }}", "1").replaceAll("${{ needs.test-slow-plan.outputs.count }}", "2")
    .replaceAll("${{ steps.plan-reading.outputs.established }}", "false").replaceAll("${{ steps.plan-reading.outputs.class }}", lane);
  const run = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", body], {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_BASE_REF: "main",
      GITHUB_EVENT_NAME: lane === "PUSH" ? "push" : "pull_request", GITHUB_STEP_SUMMARY: join(dir, "summary.md") },
  });
  return { status: run.status, out: run.stdout, calls: readFileSync(join(dir, "calls.log"), "utf8").trim(),
    evidence: readFileSync(join(dir, "flake-retry", "slow-shard-1.log"), "utf8") };
}

test("a pull request's slow tests get one retry of a failed file", (t) => {
  const run = runLane(t, "TEST_ONLY", "# tests 1\n", 0);
  assert.equal(run.calls, "npm run --silent test:slow -- --shard 1/2 --base origin/main --retry");
});

test("a slow test that passes only on its retry is recorded for the flaky-test report", (t) => {
  for (const lane of ["TEST_ONLY", "PUSH"] as const) {
    const recovered = runLane(t, lane, `not ok 1 - a slow test\n${RETRY_LINE}\nok 1 - a slow test\n`, 0);
    assert.equal(recovered.status, 0);
    assert.equal(recovered.evidence, `${RETRY_LINE}\n`);
    assert.match(recovered.out, /^ok 1 - a slow test$/m, "the job log still shows the whole run");
    assert.equal(runLane(t, lane, "# tests 1\n", 0).evidence, "", "a lane with no retry records none");
  }
  const upload = slowSteps.find((step) => step.with?.name === "flake-retry-shard-slow-${{ matrix.shard }}");
  assert.equal(upload?.with?.path, "${{ runner.temp }}/flake-retry");
  assert.match(upload?.if ?? "", /always\(\)/);
  assert.ok(ci.jobs["flake-retry-aggregate"]!.needs!.includes("test-slow"));
});

test("a slow test that fails its retry too still fails the lane with the runner's own exit code", (t) => {
  for (const lane of ["TEST_ONLY", "PUSH"] as const) {
    const failed = runLane(t, lane, `${RETRY_LINE}\nnot ok 1 - a slow test\n`, 7);
    assert.equal(failed.status, 7);
    assert.equal(failed.evidence, `${RETRY_LINE}\n`);
  }
});
