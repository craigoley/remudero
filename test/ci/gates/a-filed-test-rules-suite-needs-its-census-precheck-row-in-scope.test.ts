// @not-a-rule-suite: a unit test of one plan-lint check over fixture checkouts; it walks no repository population
/**
 * W1-T17563 — a record whose `files:` adds a rule suite must also declare scripts/census-precheck.mjs.
 *
 * The end-to-end runs use scripts/lint-plan-offline.mjs over two real git checkouts, the plan in one and the
 * code in the other, so the base fact the check reads comes from the production command and nothing is injected.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import type { Task } from "#src/lib/plan.js";
import {
  downgradeBuildVerificationForRetired, lintTask, ruleSuitePrecheckScopeViolations, type LintOpts,
} from "#src/lib/task-linter.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CHECK = "rule-suite-precheck-scope";
const SCRIPT = "scripts/census-precheck.mjs";
const HELD = "src/lib/held.ts";
const BUILT = "test/rules/built-census.test.ts";
const NEW = "test/rules/x-census.test.ts";
const NAMED = "test/y-ratchet.test.ts";
const made: GitRepo[] = [];
after(() => { for (const r of made) r.cleanup(); });

function put(root: string, rel: string, text: string): void {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function record(id: string, files: string[], note = "as filed"): string {
  return [
    `- id: ${id}`, `  title: "rule suite scope fixture ${id}"`, "  repo: remudero", "  depends_on: []",
    "  type: implement", "  design: |", "    NO-INVARIANTS: synthetic lint fixture", "  verify: auto", "  priority: 1",
    "  risk: high", "  status: queued", "  attempts: 0", "  budget_usd: 1", '  origin: "test-fixture:rule-suite-scope"',
    `  files: [${[...files, "test/held.test.ts"].join(", ")}]`, `  note: ${JSON.stringify(note)}`,
    "  acceptance:", '    - claim: "the fixture proof is resolvable"', '      proof: "unit test: test/held.test.ts"', "",
  ].join("\n");
}

/** A code checkout, and a plan checkout whose head commit (plan files only) turns `base` into `head`. */
function lintPlanOnlyChange(base: Record<string, string>, head: Record<string, string>): { code: number | null; output: string } {
  const code = gitRepo({ kind: "rule-suite-scope-code" });
  const plan = gitRepo({ kind: "rule-suite-scope-plan" });
  made.push(code, plan);
  code.addRemote("origin", "https://github.com/fixture-owner/remudero.git");
  plan.addRemote("origin", "https://github.com/fixture-owner/remudero-ops.git");
  for (const rel of [HELD, SCRIPT, BUILT, "test/held.test.ts"]) put(code.dir, rel, "export {};\n");
  put(code.dir, "plan/tasks.yaml", "[]\n");
  code.git("add", "-A");
  code.git("commit", "-qm", "code");
  const commit = (shards: Record<string, string>, subject: string): void => {
    for (const [id, text] of Object.entries(shards)) put(plan.dir, `plan/tasks.d/${id}-fixture.yaml`, text);
    plan.git("add", "-A");
    plan.git("commit", "-qm", subject);
  };
  put(plan.dir, "plan/tasks.yaml", "[]\n");
  commit(base, "plan base");
  const baseSha = plan.git("rev-parse", "HEAD");
  commit(head, "plan head");
  const run = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
    join(REPO_ROOT, "scripts/lint-plan-offline.mjs"), "--code-root", code.dir, "--base", baseSha], {
    cwd: plan.dir, encoding: "utf8", timeout: 240_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LANG: "C", TZ: "UTC" },
  });
  assert.equal(run.error, undefined, "the offline lint child completes");
  return { code: run.status, output: `${run.stdout}${run.stderr}` };
}

function task(files: string[], over: Partial<Task> = {}): Task {
  return {
    id: "ZZ-S", title: "rule suite scope", repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, files, acceptance: [{ claim: "x holds", proof: "unit test: test/held.test.ts" }], ...over,
  } as Task;
}

const ABSENT: LintOpts = { pathExistsAtBase: () => false };
const found = (t: Task, opts: LintOpts = ABSENT) => ruleSuitePrecheckScopeViolations(t, opts);

test("W1-T17563 criterion 1: lint-plan blocks a new or changed record adding a rule suite without census-precheck", () => {
  // ZZ-C1 is amended to add the suite; ZZ-C2 is newly filed with a name-matched suite outside test/rules/.
  const run = lintPlanOnlyChange(
    { "ZZ-C1": record("ZZ-C1", [HELD]) },
    { "ZZ-C1": record("ZZ-C1", [HELD, NEW]), "ZZ-C2": record("ZZ-C2", [NAMED]) },
  );
  assert.equal(run.code, 1, run.output);
  for (const [id, path] of [["ZZ-C1", NEW], ["ZZ-C2", NAMED]] as const) {
    const line = run.output.split("\n").find((l) => l.includes(`[${CHECK}] task ${id} `));
    assert.ok(line?.includes(path), `${id} is refused naming ${path}: ${run.output}`);
    assert.match(line!, /Add scripts\/census-precheck\.mjs to files:/);
    assert.match(line!, /`rmd test-place` puts it outside test\/rules\//);
    assert.match(line!, /introduced by this plan-only shard/);
  }
});

test("W1-T17563 criterion 1: any test/rules/ suite is named, and a marker cannot opt it out", () => {
  for (const path of [NEW, "test/rules/plain.test.ts", "test/unit/z-baseline.test.ts"]) {
    const [v, ...rest] = found(task([path]));
    assert.equal(rest.length, 0);
    assert.ok(v!.message.includes(path), path);
  }
  assert.equal(found(task([NEW], { note: "@not-a-rule-suite: a fixture" })).length, 1);
});

test("W1-T17563 criterion 2: an existing suite or a declared script lints as before", () => {
  const run = lintPlanOnlyChange(
    { "ZZ-P1": record("ZZ-P1", [HELD]), "ZZ-P2": record("ZZ-P2", [HELD]), "ZZ-P3": record("ZZ-P3", [NEW]) },
    {
      "ZZ-P1": record("ZZ-P1", [HELD, BUILT]),
      "ZZ-P2": record("ZZ-P2", [HELD, SCRIPT, NEW]),
      // An edit to a record that already had the finding only warns: the finding is not this edit's own.
      "ZZ-P3": record("ZZ-P3", [NEW], "re-ranked"),
    },
  );
  assert.equal(run.code, 0, run.output);
  assert.doesNotMatch(run.output, new RegExp(`\\[${CHECK}\\] task ZZ-P[12] `));
  assert.match(run.output, new RegExp(`\\[${CHECK}\\] task ZZ-P3 `), "positive control: the inherited finding is still reported");
  assert.doesNotMatch(run.output, /task ZZ-P3 .*introduced by this plan-only shard/);
});

test("W1-T17563 criterion 2: the check is silent for other paths, opted-out names and callers with no tree", () => {
  assert.deepEqual(found(task([HELD, "test/x-counts.test.ts", "test/rules/README.md"])), []);
  assert.deepEqual(found(task(["test/x-census.test.ts"], { note: "@not-a-rule-suite: a unit fixture" })), []);
  assert.deepEqual(found(task([NEW]), {}), []);
  assert.deepEqual(found(task([NEW]), { moduleExists: () => true }), []);
  assert.deepEqual(found(task([NEW, SCRIPT])), []);
  assert.deepEqual(found(task([], { files: undefined })), []);
});

test("a retired record keeps the rule-suite scope finding but is not blocked by it", () => {
  const retired = task([NEW], { status: "blocked", retirement: "withdrawn" });
  const blocking = found(task([NEW])).map((f) => ({ ...f, severity: "block" as const }));
  assert.equal(downgradeBuildVerificationForRetired(retired, blocking)[0]!.severity, "warn");
  assert.equal(lintTask(retired, ABSENT).violations.find((f) => f.check === CHECK)?.severity, "warn");
});
