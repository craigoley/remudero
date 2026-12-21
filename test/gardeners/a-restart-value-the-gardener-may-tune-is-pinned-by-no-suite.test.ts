// The config gardener tunes two rows of plan/policy.yaml. Suites that pinned the value they shipped with refused every
// change it proposed (core #22686), after a plan-only CI run that never executed them.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { RESTART_TUNE_STEP, restartPolicyRows } from "#src/lib/config-gardener.js";
import { loadPolicy, policyPath } from "#src/lib/policy.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const COMMITTED = readFileSync(policyPath(REPO_ROOT), "utf8");
const OWN = "test/gardeners/a-restart-value-the-gardener-may-tune-is-pinned-by-no-suite.test.ts";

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

/** Node with every read of the committed policy answered by `policy`. */
function nodeReading(policy: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_TEST_TUNED_POLICY: policy };
  delete env.NODE_TEST_CONTEXT;
  env.NODE_V8_COVERAGE = undefined;
  return spawnSync(process.execPath, ["--import", "tsx", "--import", "./test/helpers/tuned-policy-reads.ts", ...args],
    { cwd: REPO_ROOT, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

test("W1-T17261 criterion 1: every suite that names the restart rows passes with both rows one gardener step lower and one step higher", (t) => {
  // git lists the suites: other suites make and remove fixture trees under test/ while this one runs.
  const suites = execFileSync("git", ["grep", "-lF", "freshnessRestart", "--", "test/*.test.ts"], { cwd: REPO_ROOT, encoding: "utf8" })
    .trim().split("\n").filter((file) => file !== OWN);
  assert.ok(suites.length >= 8, `the suites are found: ${suites.join(", ")}`);
  const { dir } = ownedFixtureDir(t, "tuned-policy");
  for (const direction of [-1, 1] as const) {
    const { text, values } = tuned(direction);
    assert.notEqual(text, COMMITTED, "a step moves at least one row");
    const policy = join(dir, `policy${direction}.yaml`);
    writeFileSync(policy, text);
    const rows = loadPolicy(policy).values.freshnessRestart;
    assert.deepEqual({ scoreLimit: rows.scoreLimit, stalenessHorizonMs: rows.stalenessHorizonMs }, values);
    const run = nodeReading(policy, ["--import", "./test/setup/tmp-hygiene.ts", "--test", "--test-reporter=tap", ...suites]);
    const failed = [...run.stdout.matchAll(/^ *not ok \d+ - (.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(failed, [], `${JSON.stringify(values)}\n${run.stderr.slice(-2000)}`);
    assert.equal(run.status, 0, run.stderr.slice(-2000));
    const count = Number(/^# tests (\d+)$/m.exec(run.stdout)?.[1]);
    assert.ok(count > suites.length, `${count} tests ran`);
  }
});

test("W1-T17261 criterion 2: a suite under the tuned run sees the tuned rows however it reads the committed policy, and every other file as it is", (t) => {
  const { dir } = ownedFixtureDir(t, "tuned-reads");
  const { text } = tuned(-1);
  const policy = join(dir, "policy.yaml"), other = join(dir, "other.yaml"), suite = join(dir, "reads.test.mjs"), seen = join(dir, "seen.json");
  writeFileSync(policy, text);
  writeFileSync(other, COMMITTED);
  const root = JSON.stringify(REPO_ROOT);
  writeFileSync(suite, `
import { copyFileSync, createReadStream, readFileSync, writeFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
test("reads", async () => {
  const root = ${root}, path = join(root, "plan", "policy.yaml");
  const { policyPath } = await import(pathToFileURL(join(root, "src/lib/policy.ts")).href);
  let streamed = "";
  for await (const part of createReadStream(path, "utf8")) streamed += part;
  copyFileSync(path, ${JSON.stringify(join(dir, "copy.yaml"))});
  const handle = await open(path);
  const opened = await handle.readFile("utf8");
  await handle.close();
  writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
    joined: readFileSync(path, "utf8"),
    relative: readFileSync("plan/policy.yaml", "utf8"),
    url: readFileSync(new URL("plan/policy.yaml", pathToFileURL(root + "/")), "utf8"),
    policyPath: readFileSync(policyPath(root), "utf8"),
    promised: await readFile(path, "utf8"),
    streamed, opened,
    copied: readFileSync(${JSON.stringify(join(dir, "copy.yaml"))}, "utf8"),
    other: readFileSync(${JSON.stringify(other)}, "utf8"),
  }));
});
`);
  const run = nodeReading(policy, ["--test", suite]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const { other: untouched, ...reads } = JSON.parse(readFileSync(seen, "utf8")) as Record<string, string>;
  assert.equal(Object.keys(reads).length, 8);
  for (const [how, read] of Object.entries(reads)) assert.equal(read, text, how);
  assert.equal(untouched, COMMITTED, "a file that is not the committed policy is read as it is");
});
