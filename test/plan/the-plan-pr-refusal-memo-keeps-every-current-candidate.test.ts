import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { PLAN_PR_REFUSAL_MEMO_FILE, withPlanPrRefusalMemo } from "#src/lib/plan-pr-refusal-memo.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const LINT_RED: PlanPrPreflightResult = { ok: false, unreadable: [],
  failures: [{ check: "lint-plan", firstLine: "✗ W1-T4050: the plan repository and the code root hold different bytes for this id" }] };
const pr = { title: "plan: land task files", body: "## Acceptance\n- c | grep: x in y", headRef: "task-files-landing-x" };

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "refusal-memo-candidates");
  const plan = originWithClone(join(root, "plan"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  const code = originWithClone(join(root, "code"), { scope: t, seed: { "README.md": "code\n" } });
  plan.clone.git("fetch", "--quiet", "origin");
  const stateDir = join(root, "state");
  let runs = 0;
  const preflight = withPlanPrRefusalMemo(async () => { runs++; return LINT_RED; }, { stateDir, runtimeRoot: code.clone.dir });
  /** A candidate commit on origin/main whose tree adds one file with `text`, as a landing's commit-tree makes. */
  const candidate = (text: string): string => {
    const env = { ...process.env, GIT_INDEX_FILE: join(root, "candidate-index"), GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
    const git = (args: string[], input?: string) =>
      execFileSync("git", ["-C", plan.clone.dir, ...args], { encoding: "utf8", env, ...(input === undefined ? {} : { input }) }).trim();
    const blob = git(["hash-object", "-w", "--stdin"], text);
    git(["read-tree", "refs/remotes/origin/main"]);
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},plan/tasks.d/x.yaml`]);
    return git(["commit-tree", git(["write-tree"]), "-p", "refs/remotes/origin/main", "-m", `candidate ${text}`]);
  };
  const moveMain = () => {
    writeFileSync(join(plan.clone.dir, "README.md"), "main moves\n");
    plan.clone.git("add", "README.md");
    plan.clone.git("commit", "--quiet", "-m", "main moves");
    plan.clone.git("push", "--quiet", "origin", "HEAD:main");
    plan.clone.git("fetch", "--quiet", "origin");
  };
  const entries = () => Object.keys(JSON.parse(readFileSync(join(stateDir, PLAN_PR_REFUSAL_MEMO_FILE), "utf8")) as object).length;
  return {
    runs: () => runs, candidate, moveMain, entries,
    check: (sha: string) => preflight(plan.clone.dir, sha, { ...pr, codeRoot: code.clone.dir }),
  };
}

test("W1-T16907 criterion 1: two candidates refused on one checkout under the same body each run once, then alternate from memory", async t => {
  const f = fixture(t);
  for (let pass = 0; pass < 3; pass++) {
    await f.check(f.candidate("queue landing\n"));
    await f.check(f.candidate("parked rebuild\n"));
  }
  assert.equal(f.runs(), 2);
});

test("W1-T16907 criterion 2: a write after origin/main moves drops the checkout's entries recorded at the old main", async t => {
  const f = fixture(t);
  await f.check(f.candidate("queue landing\n"));
  await f.check(f.candidate("parked rebuild\n"));
  assert.equal(f.entries(), 2);
  f.moveMain();
  await f.check(f.candidate("queue landing\n"));
  assert.equal(f.runs(), 3);
  assert.equal(f.entries(), 1);
});
