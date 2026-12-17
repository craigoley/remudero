/**
 * W1-T17239: the gardeners' landing check parsed every changed plan/ YAML file as a list of tasks, so the config
 * gardener's one-row change of plan/policy.yaml, a mapping, was refused on every pass and never landed.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { freshMergedPlanLint, freshMergedPlanLintAsync, lintMergedPlanChange } from "#src/lib/gardener.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const POLICY = "plan/policy.yaml";
const SHARD = "plan/tasks.d/W1-T1-a.yaml";
const task = (id: string): string => `- id: ${id}\n  title: t\n  repo: remudero\n  type: implement\n  verify: auto\n`;
/** The repository's own policy file: the file the config gardener edits, whatever its rows say today. */
const policy = readFileSync(join(REPO_ROOT, POLICY), "utf8");

/** The config gardener's edit: one whole line, the restart score limit's row. */
function retuned(text: string): string {
  const next = text.replace(/^ {2}scoreLimit: \{ value: \d+/m, "  scoreLimit: { value: 37");
  assert.notEqual(next, text, "the policy file holds a scoreLimit row to change");
  return next;
}

/** A checkout one commit behind its origin's main, where main has since changed the last line of the policy file. */
function behindMain(files: Record<string, string>): { root: string } {
  const origin = gitRepo({ bare: true, branch: "main", kind: "landing-lint-origin" });
  const repo = gitRepo({ kind: "landing-lint-client" });
  repo.addRemote("origin", origin.dir);
  const commit = (path: string, text: string, message: string): void => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", path);
    repo.git("commit", "--quiet", "-m", message);
  };
  for (const [path, text] of Object.entries(files)) commit(path, text, `add ${path}`);
  repo.git("push", "--quiet", "--set-upstream", "origin", "main");
  const feature = repo.addWorktree(join(makeTempDir("landing-lint-feature"), "tree"), "feature");
  commit(POLICY, `${files[POLICY]!}# main moved on\n`, "main moves on");
  repo.git("push", "--quiet", "origin", "main");
  return { root: feature.dir };
}

test("a changed policy row passes the landing check in both the awaited and the synchronous form", async () => {
  const { root } = behindMain({ [POLICY]: policy, [SHARD]: task("W1-T1") });
  writeFileSync(join(root, POLICY), retuned(policy));
  assert.equal(await freshMergedPlanLintAsync(root, [POLICY]), undefined);
  assert.equal(freshMergedPlanLint(root, [POLICY]), undefined);

  // Both really merged and read the file: the same change, broken, is refused by each.
  writeFileSync(join(root, POLICY), `brokenRow: [1, 2\n${retuned(policy)}`);
  assert.equal((await freshMergedPlanLintAsync(root, [POLICY]))?.file, POLICY);
  assert.equal(freshMergedPlanLint(root, [POLICY])?.file, POLICY);
});

test("a changed plan file that holds no tasks is refused when its merged text is broken YAML or repeats a key", () => {
  const base = { [POLICY]: policy, [SHARD]: task("W1-T1") };
  const broken = lintMergedPlanChange({ base, changes: { [POLICY]: `brokenRow: [1, 2\n${policy}` } });
  assert.equal(broken?.file, POLICY);
  assert.match(broken?.message ?? "", /not valid YAML/);

  const repeated = lintMergedPlanChange({ base, changes: { [POLICY]: `${policy}\nfreshnessRestart: {}\n` } });
  assert.equal(repeated?.file, POLICY);
  assert.match(repeated?.message ?? "", /unique/i);

  // Broken text already on main is not this change's doing.
  assert.equal(lintMergedPlanChange({ base: { ...base, "plan/goals.d/a.yaml": "a: [1\n" }, changes: { [POLICY]: retuned(policy) } }), undefined);
});

test("a changed task file that is no task list or takes another file's id is still refused", () => {
  const base = { "plan/tasks.yaml": task("W1-T2"), [SHARD]: task("W1-T1"), [POLICY]: policy };
  for (const file of ["plan/tasks.yaml", SHARD, "plan/tasks.d/W1-T3-c.yml"]) {
    const refused = lintMergedPlanChange({ base, changes: { [file]: "id: W1-T3\ntitle: t\n" } });
    assert.equal(refused?.file, file);
    assert.match(refused?.message ?? "", /must be a YAML list of task entries/);
  }
  const twin = lintMergedPlanChange({ base, changes: { "plan/tasks.d/W1-T3-c.yaml": task("W1-T2") } });
  assert.match(twin?.message ?? "", /duplicate task id 'W1-T2'/);
});
