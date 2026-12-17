// The config gardener tunes two rows of plan/policy.yaml. Suites that pinned the value they shipped with refused every
// change it proposed (core #22686), after a plan-only CI run that never executed them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { RESTART_TUNE_STEP, restartPolicyRows } from "#src/lib/config-gardener.js";
import { loadPolicy, policyPath } from "#src/lib/policy.js";
import { committedPolicyPath, TUNED_POLICY_ENV } from "#test/helpers/committed-policy.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const COMMITTED = readFileSync(policyPath(REPO_ROOT), "utf8");
const OWN = "test/gardeners/a-restart-value-the-gardener-may-tune-is-pinned-by-no-suite.test.ts";
const SUITES = readdirSync(join(REPO_ROOT, "test"), { recursive: true, encoding: "utf8" })
  .map((file) => `test/${file}`).filter((file) => file.endsWith(".test.ts") && file !== OWN).sort()
  .map((file) => ({ file, text: readFileSync(join(REPO_ROOT, file), "utf8") }))
  .filter(({ text }) => text.includes("freshnessRestart"));
const READERS = SUITES.filter(({ text }) => text.includes("committedPolicyPath()")).map(({ file }) => file);

/** The committed policy with both rows moved one gardener step, held inside each row's bounds. */
function tuned(direction: 1 | -1): { text: string; values: Record<string, number> } {
  const values: Record<string, number> = {};
  let text = COMMITTED;
  for (const row of restartPolicyRows(COMMITTED)) {
    const to = Math.min(row.max, Math.max(row.min, Math.round(row.value * (1 + direction * RESTART_TUNE_STEP))));
    values[row.name] = to;
    text = text.replace(row.line, row.line.replace(/(\bvalue: )-?[0-9.]+/, `$1${to}`));
  }
  return { text, values };
}

test("W1-T17261 criterion 1: every suite that reads the committed restart rows passes with both rows one gardener step lower and one step higher", (t) => {
  assert.ok(READERS.length >= 6, `the suites are found: ${READERS.join(", ")}`);
  const { dir } = ownedFixtureDir(t, "tuned-policy");
  const asked = process.env[TUNED_POLICY_ENV];
  t.after(() => { if (asked === undefined) delete process.env[TUNED_POLICY_ENV]; else process.env[TUNED_POLICY_ENV] = asked; });
  for (const direction of [-1, 1] as const) {
    const { text, values } = tuned(direction);
    const file = join(dir, `policy${direction}.yaml`);
    writeFileSync(file, text);
    const rows = loadPolicy(file).values.freshnessRestart;
    assert.deepEqual({ scoreLimit: rows.scoreLimit, stalenessHorizonMs: rows.stalenessHorizonMs }, values);
    assert.notEqual(text, COMMITTED, "a step moves at least one row");
    process.env[TUNED_POLICY_ENV] = file;
    assert.equal(committedPolicyPath(), file, "the suites read the tuned copy, not the committed file");
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    env.NODE_V8_COVERAGE = undefined;
    const run = spawnSync(process.execPath, ["--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", "--test",
      "--test-reporter=tap", ...READERS], { cwd: REPO_ROOT, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const failed = [...run.stdout.matchAll(/^ *not ok \d+ - (.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(failed, [], `${JSON.stringify(values)}\n${run.stderr.slice(-2000)}`);
    assert.equal(run.status, 0, run.stderr.slice(-2000));
    const count = Number(/^# tests (\d+)$/m.exec(run.stdout)?.[1]);
    assert.ok(count > READERS.length, `${count} tests ran`);
  }
});

test("W1-T17261 criterion 2: a suite that names the restart rows reads the committed policy only through the helper", () => {
  const direct = SUITES.filter(({ text }) => /policyPath\(REPO_ROOT\)/.test(text)).map(({ file }) => file);
  assert.deepEqual(direct, [], "read it with committedPolicyPath(), so the tuned run above covers the suite");
});
