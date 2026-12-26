// @census-reads: test/ scripts/test-placement/subsystem-map.json — where each test file sits, judged against the merge base.
// W1-T9876: git merges an in-flight flat addition cleanly, so only a check can keep new tests out of test/ itself.
// Every bound is read off `git merge-base HEAD origin/main`; no count is recorded here.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { placementSubsystemMap, type Task } from "#src/lib/plan.js";
import { RULE_SUITE_NAME_RE } from "#src/lib/rule-suites.js";
import { lintTask, type LintOpts } from "#src/lib/task-linter.js";
import type { SubsystemMap } from "#src/lib/test-placement.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SUPPORT_FOLDERS = new Set(["helpers", "setup", "lib", "fixtures"]);
const isTestFile = (path: string): boolean => path.startsWith("test/") && path.endsWith(".test.ts");
const isFlat = (path: string): boolean => dirname(path) === "test";

interface Placement {
  /** Test files found on disk, and the separate `git ls-files` listing they must equal. */
  inspected: string[];
  listed: string[];
  flatAtHead: number;
  flatAtBase: number;
  /** New paths a merge-base shard already names: allowed, and printed as debt. */
  legacy: string[];
  newFlat: string[];
  newUnmapped: string[];
  /** Folders outside the map that already held tests at the merge base. */
  unmappedDebt: string[];
  ruleNamed: string[];
}

function git(root: string, ...args: string[]): string[] {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
}

/** Does a plan shard at `base` name exactly this path? `git grep` exits 1 for no match. */
function namedByPlanAt(root: string, base: string, path: string): boolean {
  const found = spawnSync("git", ["grep", "-h", "-F", "-e", path, base, "--", "plan/tasks.yaml", "plan/tasks.d"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(found.status === 0 || found.status === 1, `git grep over the merge base's plan failed: ${found.stderr}`);
  const exact = new RegExp(`(?<![\\w./-])${path.replaceAll(".", "\\.")}(?![\\w/-])`);
  return exact.test(found.stdout);
}

function mapped(folder: string, map: SubsystemMap): boolean {
  const [top = "", second, ...deeper] = folder.split("/");
  if (SUPPORT_FOLDERS.has(top)) return true;
  return map.folders.includes(top) && deeper.length === 0 && (second === undefined || (map.second_level[top] ?? []).includes(second));
}

function inspect(root: string, map: SubsystemMap = placementSubsystemMap()): Placement {
  const base = execFileSync("git", ["merge-base", "HEAD", "origin/main"], { cwd: root, encoding: "utf8" }).trim();
  // The walk sees an uncommitted file, so a new test is judged before it is committed.
  const inspected = readdirSync(join(root, "test"), { recursive: true, encoding: "utf8" })
    .map((rel) => `test/${rel}`)
    .filter(isTestFile)
    .sort();
  const listed = [...new Set(git(root, "ls-files", "-z", "--cached", "--others", "--", "test"))]
    .filter((path) => isTestFile(path) && existsSync(join(root, path)))
    .sort();
  const atBase = new Set(git(root, "ls-tree", "-r", "-z", "--name-only", base, "--", "test").filter(isTestFile));
  // `git diff --diff-filter=A` does not list a rename, so a renamed test is not a new flat one.
  const renames = git(root, "diff", "--name-status", "-z", "--find-renames", "--diff-filter=R", base, "--", "test");
  const renamed = new Set(renames.filter((_, i) => i % 3 === 2 && atBase.has(renames[i - 1]!)));
  const unmapped = (path: string): boolean => !isFlat(path) && !mapped(dirname(path).slice("test/".length), map);
  // A rename into a folder outside the map is still judged: the folder is what is refused there.
  const judged = inspected.filter((path) => !atBase.has(path) && (isFlat(path) ? !renamed.has(path) : unmapped(path)));
  const legacy = judged.filter((path) => namedByPlanAt(root, base, path));
  const refused = judged.filter((path) => !legacy.includes(path));
  return {
    inspected,
    listed,
    flatAtHead: inspected.filter(isFlat).length,
    flatAtBase: [...atBase].filter(isFlat).length,
    legacy,
    newFlat: refused.filter(isFlat),
    newUnmapped: refused.filter((path) => !isFlat(path)),
    unmappedDebt: [...new Set([...atBase].filter(unmapped).map((path) => dirname(path)))].sort(),
    ruleNamed: inspected.filter((path) => dirname(path).split("/").slice(1).some((segment) => RULE_SUITE_NAME_RE.test(segment))),
  };
}

const PLACE = "put it in the folder `rmd test-place` prints";

function newFlatViolations(p: Placement): string[] {
  return p.newFlat.map((path) => `${path} is a new test directly under test/: ${PLACE}`);
}

function flatCountViolations(p: Placement): string[] {
  const allowed = p.flatAtBase + p.legacy.filter(isFlat).length;
  return p.flatAtHead <= allowed ? [] : [`${p.flatAtHead} tests sit directly under test/, above the ${allowed} the merge base allows`];
}

function folderViolations(p: Placement): string[] {
  return [
    ...p.newUnmapped.map((path) => `${path} is in a folder scripts/test-placement/subsystem-map.json does not name: ${PLACE}`),
    ...p.ruleNamed.map((path) => `${path} is in a folder named like a rule suite (${RULE_SUITE_NAME_RE.source})`),
  ];
}

function printDebt(t: TestContext, p: Placement): void {
  for (const path of p.legacy) t.diagnostic(`legacy debt, named by a merge-base shard: ${path}`);
  for (const folder of p.unmappedDebt) t.diagnostic(`legacy debt, folder outside the map: ${folder}`);
}

const LEGACY_SHARD = "- id: W1-T1\n  files:\n    - test/legacy.test.ts\n    - test/cli-old/legacy.test.ts\n    - web/test/other.test.ts\n";

/** A branch off `origin/main` whose merge base holds two flat tests, one unmapped folder and one shard. */
function fixtureRepo(): GitRepo {
  const repo = gitRepo({ kind: "test-placement" });
  write(repo, "test/one.test.ts");
  write(repo, "test/two.test.ts");
  write(repo, "test/infra/mapped.test.ts");
  write(repo, "test/old-folder/debt.test.ts");
  write(repo, "plan/tasks.d/w1.yaml", LEGACY_SHARD);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "--quiet", "-b", "branch");
  return repo;
}

/** Each file holds its own path by default, so git pairs only a moved file with its old name. */
function write(repo: GitRepo, path: string, text = `// ${path}\n`): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

function commit(repo: GitRepo): void {
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "change");
}

test("W1-T9876: a new flat test is refused", (t) => {
  const repo = fixtureRepo();
  assert.deepEqual(newFlatViolations(inspect(repo.dir)), [], "the merge base's own flat tests are not new");
  write(repo, "test/planted.test.ts");
  assert.deepEqual(inspect(repo.dir).newFlat, ["test/planted.test.ts"], "refused before it is committed");
  commit(repo);
  assert.match(newFlatViolations(inspect(repo.dir)).join("\n"), /test\/planted\.test\.ts is a new test directly under test\//);

  repo.git("mv", "test/one.test.ts", "test/renamed.test.ts");
  commit(repo);
  assert.deepEqual(inspect(repo.dir).newFlat, ["test/planted.test.ts"], "a renamed flat test is not a new one");

  const live = inspect(REPO_ROOT);
  printDebt(t, live);
  assert.ok(live.inspected.length > 0, "the walk must see the tree");
  assert.deepEqual(live.inspected, live.listed, "the walk and `git ls-files` must inspect the same files");
  assert.deepEqual(newFlatViolations(live), []);
});

test("W1-T9876: a flat test named by a shard on the merge base is allowed as legacy debt", () => {
  const repo = fixtureRepo();
  write(repo, "test/legacy.test.ts");
  // A shard the branch itself adds allows nothing, and neither does a longer path that ends in the same text.
  write(repo, "plan/tasks.d/w2.yaml", "- id: W1-T2\n  files:\n    - test/self-named.test.ts\n");
  write(repo, "test/self-named.test.ts");
  write(repo, "test/other.test.ts");
  commit(repo);
  const placement = inspect(repo.dir);
  assert.deepEqual(placement.legacy, ["test/legacy.test.ts"]);
  assert.deepEqual(placement.newFlat, ["test/other.test.ts", "test/self-named.test.ts"]);
  rmSync(join(repo.dir, "test/self-named.test.ts"));
  rmSync(join(repo.dir, "test/other.test.ts"));
  assert.deepEqual([...newFlatViolations(inspect(repo.dir)), ...flatCountViolations(inspect(repo.dir))], []);
});

test("W1-T9876: the flat count may not rise above the merge base", () => {
  const repo = fixtureRepo();
  write(repo, "test/planted.test.ts");
  commit(repo);
  assert.deepEqual(flatCountViolations(inspect(repo.dir)), ["3 tests sit directly under test/, above the 2 the merge base allows"]);
  repo.git("mv", "test/one.test.ts", "test/infra/one.test.ts");
  commit(repo);
  assert.deepEqual(flatCountViolations(inspect(repo.dir)), [], "the count is level again");
  assert.deepEqual(inspect(repo.dir).newFlat, ["test/planted.test.ts"], "a level count does not admit a new flat path");
  assert.deepEqual(flatCountViolations(inspect(REPO_ROOT)), []);
});

test("W1-T9876: a folder outside the map or named like a rule suite is refused", () => {
  const repo = fixtureRepo();
  write(repo, "test/helpers/support.test.ts");
  write(repo, "test/ci/gates/second-level.test.ts");
  commit(repo);
  assert.deepEqual(folderViolations(inspect(repo.dir)), []);
  assert.deepEqual(inspect(repo.dir).unmappedDebt, ["test/old-folder"]);

  write(repo, "test/census-x/planted.test.ts");
  write(repo, "test/infra/nested/planted.test.ts");
  write(repo, "test/old-folder/planted.test.ts");
  write(repo, "test/cli-old/legacy.test.ts");
  commit(repo);
  const placement = inspect(repo.dir);
  assert.deepEqual(placement.newUnmapped, [
    "test/census-x/planted.test.ts",
    "test/infra/nested/planted.test.ts",
    "test/old-folder/planted.test.ts",
  ]);
  assert.deepEqual(placement.ruleNamed, ["test/census-x/planted.test.ts"]);
  assert.equal(folderViolations(placement).length, 4);

  repo.git("mv", "test/two.test.ts", "test/census-x/moved.test.ts");
  commit(repo);
  assert.ok(inspect(repo.dir).newUnmapped.includes("test/census-x/moved.test.ts"), "a move does not admit a folder");

  assert.deepEqual(folderViolations(inspect(REPO_ROOT)), []);
});

test("W1-T9876: lint refuses a new shard that names a flat test absent at base", () => {
  const shard = (path: string, proof = `unit test: ${path}`): Task => ({
    id: "W1-T9999", title: "a shard that files a test", repo: "remudero", depends_on: [], type: "implement",
    verify: "auto", risk: "low", status: "queued", attempts: 0, files: ["src/lib/x.ts"], acceptance: [{ claim: "x holds", proof }],
  }) as Task;
  const refusals = (task: Task, opts: LintOpts): string[] =>
    lintTask(task, opts).violations.filter((v) => v.check === "new-shard-flat-test" && v.severity === "block").map((v) => v.message);
  const fresh: LintOpts = { riskTransition: { baseTask: undefined }, pathExistsAtBase: () => false };

  const [message, ...rest] = refusals(shard("test/x-counts.test.ts"), fresh);
  assert.equal(rest.length, 0);
  assert.match(message!, /names test\/x-counts\.test\.ts directly under test\/.*`rmd test-place`/);
  assert.equal(refusals(shard("test/x-counts.test.ts", "grep: holds in test/x-counts.test.ts"), fresh).length, 1);
  assert.equal(refusals({ ...shard("x"), files: ["test/x-counts.test.ts"] }, fresh).length, 1, "files: names it too");
  // The changed-tasks pass of `lint-plan --base` says "new" this way.
  const changed: LintOpts = {
    postMergeAmendment: { statusResolvable: true, merged: false, baseAcceptance: undefined, baseTask: undefined, followUpFiled: false },
    baseAcceptance: [],
    moduleExists: () => false,
  };
  assert.equal(refusals(shard("test/x-counts.test.ts"), changed).length, 1);

  assert.deepEqual(refusals(shard("test/infra/x-counts.test.ts"), fresh), [], "a folder path passes");
  assert.deepEqual(refusals(shard("test/x-counts.test.ts"), { ...fresh, pathExistsAtBase: () => true }), []);
  const existing = shard("test/x-counts.test.ts");
  assert.deepEqual(refusals(existing, { riskTransition: { baseTask: existing }, pathExistsAtBase: () => false }), []);
  assert.deepEqual(refusals(existing, { riskTransition: { baseTask: undefined } }), [], "no base fact, no opinion");
});
