import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveProjectPreflight, runProjectPreflight } from "#src/lib/ci-project-preflight.js";
import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const LINT_SCRIPT = "scripts/core-lint-changed-records.mts";
const LINT_STEP = "project:core-lint-changed-records";
const COMMIT_STEPS = ["commitlint", "emitter-checks"];

function put(repo: GitRepo, path: string, content: string) {
  const file = join(repo.dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function commit(repo: GitRepo, subject: string) {
  repo.git("add", "--all");
  repo.git("commit", "-qm", `test(ops): ${subject}`);
  return repo.git("rev-parse", "HEAD");
}

function catalog(t: TestContext, script = "") {
  const repo = gitRepo({ kind: "ops-preflight", scope: t });
  repo.addRemote("origin", "https://github.com/craigoley/remudero-ops.git");
  put(repo, LINT_SCRIPT, script);
  put(repo, "plan/tasks.d/edited.yaml", "title: before\n");
  put(repo, "plan/tasks.d/unchanged.yaml", "title: unchanged\n");
  put(repo, "plan/tasks.d/deleted.yml", "title: deleted\n");
  const base = commit(repo, "seed catalog");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  return { ...repo, base };
}

test("W1-T16310 criterion 1: the catalog resolves with its readable script as the only quality declaration", t => {
  const repo = catalog(t);
  const project = resolveProjectPreflight(repo.dir);
  assert.equal(project.kind, "consumer", JSON.stringify(project));
  assert.equal(project.repository, "craigoley/remudero-ops");
  assert.equal(project.recordLint, join(repo.dir, LINT_SCRIPT));
  for (const options of [{ coverage: true }, { proofs: true }]) {
    assert.equal(resolveProjectPreflight(repo.dir, options).kind, "unavailable");
  }
  rmSync(join(repo.dir, LINT_SCRIPT));
  const missing = resolveProjectPreflight(repo.dir);
  assert.equal(missing.kind, "unavailable");
  assert.match(missing.reason, /core-lint-changed-records\.mts/);
});

test("W1-T16310 criterion 2: lint receives only added and edited records in the requested range", t => {
  const repo = catalog(t);
  const added = put(repo, "plan/tasks.d/added record.yml", "title: added\n");
  const edited = put(repo, "plan/tasks.d/edited.yaml", "title: after\n");
  rmSync(join(repo.dir, "plan/tasks.d/deleted.yml"));
  put(repo, "plan/tasks.d/notes.txt", "notes\n");
  put(repo, "plan/tasks.yaml", "[]\n");
  put(repo, ".remudero/layout.json", '{"planDir":"alternate"}');
  put(repo, "alternate/tasks.d/ignored.yaml", "title: outside the catalog\n");
  const changed = commit(repo, "add and edit task records");
  put(repo, "plan/tasks.d/later.yaml", "title: later\n");
  const later = commit(repo, "add a record outside the range");
  put(repo, "README.md", "docs\n");
  const docs = commit(repo, "edit documentation");
  const lintCalls: Parameters<PreflightSpawn>[] = [];
  const script = join(repo.dir, LINT_SCRIPT);
  const spawn: PreflightSpawn = (file, args, opts) => {
    if (args.includes(script)) lintCalls.push([file, args, opts]);
    return { status: 0, stdout: "", stderr: "" };
  };
  const project = resolveProjectPreflight(repo.dir, { ciParity: true });
  const result = runProjectPreflight(project, { range: { from: repo.base, to: changed }, spawn });
  assert.equal(result.ok, true);
  assert.deepEqual(result.steps.map(step => step.name), [...COMMIT_STEPS, LINT_STEP]);
  assert.deepEqual(lintCalls, [[process.execPath, ["--import", "tsx", script, added, edited], {
    cwd: REPO_ROOT, env: { CORE_ROOT: REPO_ROOT, OPS_ROOT: repo.dir },
  }]]);

  lintCalls.length = 0;
  const noRecords = runProjectPreflight(project, { range: { from: later, to: docs }, spawn });
  assert.equal(noRecords.ok, true);
  assert.deepEqual(noRecords.steps.map(step => step.name), COMMIT_STEPS);
  assert.deepEqual(lintCalls, []);
});

test("W1-T16310 criterion 3: record lint failures retain the output and fail preflight", t => {
  const repo = catalog(t, `
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const [record] = process.argv.slice(2);
    if (process.env.CORE_ROOT !== process.cwd() || record !== join(process.env.OPS_ROOT!, "plan/tasks.d/edited.yaml")) {
      throw new Error("fixture received unexpected roots or record");
    }
    console.error(readFileSync(record!, "utf8").trim());
    process.exitCode = 2;
  `);
  put(repo, "plan/tasks.d/edited.yaml", "title: lint rejected this record\n");
  commit(repo, "edit a record rejected by lint");
  const project = resolveProjectPreflight(repo.dir);
  const result = runProjectPreflight(project);
  assert.deepEqual(result.steps.map(step => [step.name, step.ok]), [["commitlint", true], ["emitter-checks", true], [LINT_STEP, false]]);
  assert.equal(result.ok, false);
  assert.match(result.steps.at(-1)!.detail, /lint rejected this record/);

  const badRange = runProjectPreflight(project, { range: { from: "missing-base", to: "HEAD" }, spawn: () => {
    return { status: 0, stdout: "", stderr: "" };
  } });
  assert.equal(badRange.ok, false);
  assert.equal(badRange.steps.at(-1)?.name, LINT_STEP);
  assert.match(badRange.steps.at(-1)!.detail, /missing-base/);
});

test("W1-T16310 criterion 4: the exact origin is required and consumer command lists stay pinned", t => {
  const ops = catalog(t);
  assert.equal(resolveProjectPreflight(ops.dir).kind, "consumer");
  for (const path of ["another-owner/remudero-ops", "craigoley/unregistered"]) {
    ops.git("remote", "set-url", "origin", `https://github.com/${path}.git`);
    const result = resolveProjectPreflight(ops.dir);
    assert.equal(result.kind, "unavailable");
    assert.ok(result.reason.includes(`unregistered quality profile: ${path}`));
  }

  const consoleChecks = ["check-plan-dependencies", "check-core-contract-compatibility", "check-core-write-parity", "check-core-read-contract"];
  const cases = [
    { name: "remudero-console", checks: consoleChecks, tools: ["tsc", "vitest", "next", "playwright"], scripts: {
      typecheck: "tsc --noEmit", "test:unit": "vitest run tests/unit", build: "next build", "test:e2e": "playwright test",
    }, defaults: ["npm run typecheck", "npm run test:unit -- --maxWorkers=1"],
    parity: ["npm run typecheck", "npm run test:unit -- --maxWorkers=1", "npm run build", "npm run test:e2e", "npm audit --audit-level=high"] },
    { name: "wreckterra", checks: [], tools: ["tsc", "vitest", "vite"], scripts: {
      typecheck: "tsc --noEmit", test: "vitest run --maxWorkers=1", "test:coverage": "vitest run --coverage --maxWorkers=1",
      build: "tsc --noEmit && vite build", security: "npm audit --audit-level=low",
    }, defaults: ["npm run typecheck", "npm run test", "npm run build", "npm run security"],
    parity: ["npm run typecheck", "npm run test:coverage", "npm run build", "npm run security"] },
  ];
  for (const { name, checks, tools, scripts, defaults, parity } of cases) {
    const repo = gitRepo({ kind: "consumer-preflight", scope: t });
    repo.addRemote("origin", `https://github.com/craigoley/${name}.git`);
    put(repo, "package.json", JSON.stringify({ scripts }));
    put(repo, "tsconfig.json", "{}");
    for (const tool of tools) chmodSync(put(repo, `node_modules/.bin/${tool}`, ""), 0o755);
    const checkCommands = checks.map(check => `node scripts/${check}.mjs`);
    for (const check of checks) put(repo, `scripts/${check}.mjs`, "");
    const declarations = [...checkCommands, ...Object.keys(scripts).map(key => `npm run ${key}`), "npm audit --audit-level=high"];
    put(repo, ".github/workflows/ci.yml", `jobs:\n  quality:\n    steps:\n${declarations.map(run => `      - run: ${run}`).join("\n")}\n`);
    for (const ciParity of [false, true]) {
      const project = resolveProjectPreflight(repo.dir, { ciParity });
      assert.equal(project.kind, "consumer");
      const actual = project.commands.map(({ file, args }) => [file === process.execPath ? "node" : file,
        ...args.map(arg => arg.replace(`${repo.dir}/`, ""))].join(" "));
      assert.deepEqual(actual, [...checkCommands, ...(ciParity ? parity : defaults)]);
    }
  }
});
