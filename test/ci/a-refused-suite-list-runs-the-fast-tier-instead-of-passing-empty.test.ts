// When a shard's own selector refused the plan or test-only list, the Test step said it was "taking the complete
// source-CI fallback". On a pull request that fallback then hit the W1-T3207 skip: the coverage lane owns a source
// diff's verdict. But that lane skips plan and test-only diffs, so the job passed with no test run anywhere.
// A test-only pull request that deletes a suite is enough: the selector refuses a list naming a missing file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { name?: string; run?: string };
const ci = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
const TEST_STEP = ci.jobs.ci!.steps.find((s) => s.name === "Test")!.run!;

/** Runs ci-shard 3/8's real Test step on a pull request. `node` is a stub that logs its calls; `refuse` makes the
 *  shard's selector refuse the list, as it does for a duplicate, a missing file or an unreadable manifest. */
function shard(t: TestContext, cls: string, testOnlyRun: string, refuse: boolean) {
  const dir = ownedFixtureDir(t, "refused-list").dir;
  for (const folder of ["bin", "test"]) mkdirSync(join(dir, folder));
  writeFileSync(join(dir, "test", "x.test.ts"), "");
  writeFileSync(join(dir, "test-only-run.txt"), testOnlyRun);
  writeFileSync(join(dir, "bin", "node"), `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls.log"
case "$*" in
  *--select-candidates*) ${refuse ? "echo 'selection refused' >&2; exit 1" : 'cat "$3"; echo "test-tier-manifest: plan-reading shard summary candidate_count=1" >&2'} ;;
  *--list-plan-reading-suites*) echo test/x.test.ts ;;
  *) printf '# tests 1\\n# pass 1\\n# fail 0\\n' ;;
esac
`);
  chmodSync(join(dir, "bin", "node"), 0o755);
  writeFileSync(join(dir, "step.sh"), TEST_STEP.replaceAll("${{ steps.classify.outputs.class }}", cls).replaceAll("${{ matrix.shard }}", "3"));
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "step.sh"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", GITHUB_STEP_SUMMARY: join(dir, "summary.md"), RUNNER_TEMP: dir },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "";
  return { out: r.stdout, fastTier: /--run fast --shard 3\/8/.test(calls), candidates: /--run-candidates .* --shard 3\/8/.test(calls) };
}

function refusedRunsTheFastTier(t: TestContext, cls: string, testOnlyRun: string) {
  const refused = shard(t, cls, testOnlyRun, true);
  assert.equal(refused.fastTier, true, `the shard passed having run nothing: ${refused.out}`);
  assert.doesNotMatch(refused.out, /W1-T3207: coverage-ratchet owns/);
  // The control: a list the selector takes still runs alone.
  const taken = shard(t, cls, testOnlyRun, false);
  assert.deepEqual([taken.fastTier, taken.candidates], [false, true], taken.out);
}

test("a test-only pull request whose suite list is refused runs the fast tier", (t) => {
  refusedRunsTheFastTier(t, "SOURCE", "files\ntest/x.test.ts\n");
});

test("a plan-only pull request whose suite list is refused runs the fast tier", (t) => {
  refusedRunsTheFastTier(t, "PLAN_ONLY", "");
});
