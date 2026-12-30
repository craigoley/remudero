import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function lint(title: string) {
  const result = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "node_modules", ".bin", "commitlint"), "--config", "commitlint.config.mjs", "--verbose"],
    { cwd: REPO_ROOT, input: `${title}\n`, encoding: "utf8" },
  );
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

test("W1-T6013 criterion 1: test/a-wip-titled-pr-is-refused-at-merge.test.ts", () => {
  for (const title of [
    "chore(serve): wip serve plan reload in place",
    "chore(wip): x",
    "wip: x",
    "chore(serve): reload plan (WiP)",
    "chore(WIP)!: reload plan",
    "chore(wip): 1.2.3",
    "chore(release): 1.2.3+wip",
    "chore(wip):1.2.3",
    "chore(release):1.2.3+wip",
    "fixup!: wip serve plan reload in place",
  ]) {
    const { status, output } = lint(title);
    assert.equal(status, 1, `${title}\n${output}`);
    assert.match(output, /retitle the PR for what it completes.*\[no-wip\]/);
  }

  for (const title of [
    "fix(janitor): wipe stale caches",
    "feat(drain): honour wip_limit",
    "test(wipetest): run wipetest",
    "fix(search): index wipé",
    "chore(release): 1.2.3+wipetest",
    "chore(release):1.2.3+wipetest",
    "fixup! chore(serve): wip serve plan reload in place",
  ]) {
    const { status, output } = lint(title);
    assert.equal(status, 0, `${title}\n${output}`);
  }
});
