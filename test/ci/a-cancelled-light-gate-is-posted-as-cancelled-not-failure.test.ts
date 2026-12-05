import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { successfulReporterSetupFixture } from "#test/helpers/reporter-setup.js";

type Step = { env?: Record<string, string>; run?: string };

function runReporter(t: TestContext, outcomes: Record<string, string>, setupSucceeded = true): string[] {
  const workflow = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: { commitlint: { steps: Step[] } };
  };
  const reporter = workflow.jobs.commitlint.steps.find((step) => step.run?.includes("report()"));
  assert.ok(reporter?.run && reporter.env);

  const { dir } = ownedFixtureDir(t, "light-gate-reporter");
  const gh = ghShim([], { parent: dir });
  const setup = successfulReporterSetupFixture(reporter.env);
  const gateOutcomes = Object.fromEntries(Object.keys(reporter.env)
    .filter((name) => name.startsWith("OUTCOME_"))
    .map((name) => [name, outcomes[name] ?? "success"]));
  // A cancelled step can leave a partial log. Its posted title should still name that step.
  writeFileSync(join(dir, "rule-checks.log"), "partial-census: BLOCKED -- unfinished output\n");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-c", reporter.run], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      ...gateOutcomes,
      PATH: [gh.dir, process.env.PATH].join(delimiter),
      GITHUB_REPOSITORY: "owner/repo",
      HEAD_SHA: "a".repeat(40),
      POSTING_JOB_ID: "11",
      POSTING_RUN_ID: "7",
      POSTING_RUN_ATTEMPT: "1",
      GATE_REPORT_DIR: dir,
      SETUP_OUTCOMES: setupSucceeded ? setup : setup.replace("install=success", "install=failure"),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return gh.calls();
}

function checkRun(calls: string[], name: string): { conclusion: string; title: string } {
  const call = calls.find((entry) => entry.includes(` -f name=${name} `));
  assert.ok(call, `the reporter must post ${name}`);
  const fields = / -f conclusion=(\S+) -f output\[title\]=(.*?) -f output\[summary\]=/.exec(call);
  assert.ok(fields, `the ${name} post must carry a conclusion and title`);
  return { conclusion: fields[1]!, title: fields[2]! };
}

test("W1-T8946: a cancelled gate step posts a cancelled check run", (t) => {
  const calls = runReporter(t, {
    OUTCOME_RULE_CHECKS: "cancelled",
    OUTCOME_LEAK_GREP: "skipped",
    OUTCOME_DEPCRUISE: "cancelled",
    OUTCOME_CYCLE_RATCHET: "cancelled",
  });
  assert.deepEqual(checkRun(calls, "rule-checks"), { conclusion: "cancelled", title: "Cancelled: rule-checks" });
  assert.deepEqual(checkRun(calls, "depcruise"), { conclusion: "cancelled", title: "Cancelled: depcruise, cycle-ratchet" });
  assert.equal(checkRun(calls, "leak-grep").conclusion, "success");
  assert.equal(checkRun(calls, "claims").conclusion, "success");
});

test("W1-T8946: a failed constituent still posts failure beside a cancelled one", (t) => {
  const calls = runReporter(t, {
    OUTCOME_LEARNINGS_BUDGET_RATCHET: "cancelled",
    OUTCOME_CLAUDE_MD_BUDGET_RATCHET: "failure",
    OUTCOME_DEPCRUISE: "failure",
    OUTCOME_CYCLE_RATCHET: "cancelled",
    OUTCOME_SOURCE_SIZE: "",
  });
  assert.equal(checkRun(calls, "learnings-budget-ratchet").conclusion, "failure");
  assert.equal(checkRun(calls, "depcruise").conclusion, "failure");
  assert.equal(checkRun(calls, "source-size").conclusion, "failure");

  const setupFailed = checkRun(runReporter(t, { OUTCOME_RULE_CHECKS: "cancelled" }, false), "rule-checks");
  assert.equal(setupFailed.conclusion, "failure");
  assert.match(setupFailed.title, /setup did not succeed \(install=failure\)/);
});
