/**
 * W1-T16824: `lint-plan --code-root` reads each plan with its verify as written, so a value outside auto|human
 * is a `shard-shape` finding on its record and not a refusal to load the plan.
 *
 * The test runs the production entry, scripts/lint-plan-offline.mjs, as a child process over two real git
 * checkouts: a plan checkout and a code root. Nothing in the lint is injected.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CHILD_TIMEOUT_MS = 240_000;

/** One task record, lint-clean apart from the `verify` value it is given. */
function taskYaml(id: string, verify: string): string {
  return [
    `- id: ${id}`, `  title: "invalid verify fixture ${id}"`, "  repo: remudero", "  depends_on: []",
    "  type: implement", "  design: |", "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
    `  verify: ${verify}`, "  priority: 1", "  risk: low", "  status: queued", "  attempts: 0", "  budget_usd: 1",
    '  origin: "test-fixture:invalid-verify"', "  files: [src/lib/held.ts, test/held.test.ts]", "  acceptance:",
    '    - claim: "the fixture proof is resolvable"', '      proof: "unit test: test/held.test.ts"', "",
  ].join("\n");
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

const made: GitRepo[] = [];
after(() => { for (const r of made) r.cleanup(); });

function checkout(kind: string, repoName: string, files: Record<string, string>): GitRepo {
  const repo = gitRepo({ kind });
  made.push(repo);
  repo.addRemote("origin", `https://github.com/fixture-owner/${repoName}.git`);
  for (const [rel, text] of Object.entries(files)) put(repo.dir, rel, text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  return repo;
}

test("W1-T16824 criterion 1: lint-plan --code-root reports invalid verify as shard-shape", () => {
  // The code root's own plan holds an invalid verify too: loading that plan must not abort either.
  const code = checkout("invalid-verify-code", "remudero", {
    "src/lib/held.ts": "export function heldValue(): number { return 1; }\n",
    "test/held.test.ts": 'import { test } from "node:test"; test("held", () => {});\n',
    "plan/tasks.yaml": "[]\n",
    "plan/tasks.d/ZZ-T1-code-root.yaml": taskYaml("ZZ-T1", "code-root-bad"),
  });
  const plan = checkout("invalid-verify-plan", "remudero-ops", { "plan/tasks.yaml": "[]\n" });
  const base = plan.git("rev-parse", "HEAD");
  put(plan.dir, "plan/tasks.d/ZZ-T2-plan.yaml", taskYaml("ZZ-T2", "manual"));
  plan.git("add", "-A");
  plan.git("commit", "-qm", "file a task");

  const run = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
    join(REPO_ROOT, "scripts/lint-plan-offline.mjs"), "--repo-root", plan.dir, "--base", base, "--code-root", code.dir], {
    cwd: plan.dir, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LANG: "C", TZ: "UTC" },
  });
  assert.equal(run.error, undefined, "the offline lint child completes");
  const output = `${run.stdout}${run.stderr}`;

  // A newly filed record blocks on its shard-shape finding (exit 1); a plan that fails to load exits 2.
  assert.equal(run.status, 1, output);
  assert.match(output, /\[shard-shape\] task ZZ-T2: verify must be "auto" or "human", got "manual"/, output);
  assert.match(output, /rmd lint-plan: 1 task\(s\) checked/, output);
  assert.doesNotMatch(output, /invalid verify/, output);
});
