import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  codeCatalogReadCountForTests,
  loadPlan,
  loadPlanAtRef,
  loadPlanAtRefAsync,
  loadPlanKeepingUnseenDependencies,
  mergePlanBlobs,
  PlanError,
  resetCodeCatalogRootForTests,
} from "#src/lib/plan.js";

const DEP = "W1-T9710";
const CORE = "W1-T10052";

function record(id: string, repo: string, dependsOn: string[] = []): string {
  return [
    `- id: ${id}`,
    `  title: Test task ${id}`,
    `  repo: ${repo}`,
    "  type: implement",
    `  files: [src/${id}.ts]`,
    dependsOn.length > 0 ? `  depends_on: [${dependsOn.join(", ")}]` : "",
    "",
  ].join("\n");
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" });
}

/** A checkout whose origin is `origin` (no network: `git remote add` only), holding `tasks` as its plan, committed. */
function checkout(parent: string, name: string, origin: string | undefined, tasks: string[]): string {
  const root = join(parent, name);
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), tasks.join("\n"));
  execFileSync("git", ["init", "-q", root], { stdio: "ignore" });
  if (origin !== undefined) git(root, "remote", "add", "origin", origin);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "plan");
  return root;
}

let scratch: string;
let codeRoot: string;
let satelliteRoot: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "rmd-code-catalog-"));
  codeRoot = checkout(scratch, "code", "https://github.com/owner/remudero.git", [record(DEP, "remudero")]);
  satelliteRoot = checkout(scratch, "satellite", "https://github.com/owner/remudero-ops.git",
    [record(CORE, "remudero", [DEP])]);
  resetCodeCatalogRootForTests(codeRoot);
});

afterEach(() => {
  resetCodeCatalogRootForTests();
  rmSync(scratch, { recursive: true, force: true });
});

const planPath = (root: string): string => join(root, "plan", "tasks.yaml");

function refusal(run: () => unknown, dep = DEP, id = CORE): void {
  assert.throws(run, (e: unknown) => e instanceof PlanError && e.message === `task ${id}: depends_on unknown task '${dep}'`);
}

test("W1-T16243 criterion 1: a satellite plan resolves a core record dependency in the code catalog", () => {
  const plan = loadPlan(planPath(satelliteRoot));
  assert.deepEqual(plan.byId.get(CORE)?.depends_on, [DEP]);
  assert.equal(plan.byId.has(DEP), false, "the dependency is resolved, not copied into the satellite's plan");
  assert.equal(codeCatalogReadCountForTests(), 1);
});

test("W1-T16243 criterion 2: a satellite checkout read at a ref resolves the same edge", async () => {
  assert.deepEqual(loadPlanAtRef(satelliteRoot, "plan/tasks.yaml", "HEAD").byId.get(CORE)?.depends_on, [DEP]);
  const plan = await loadPlanAtRefAsync(satelliteRoot, "plan/tasks.yaml", "HEAD");
  assert.deepEqual(plan.byId.get(CORE)?.depends_on, [DEP]);
});

test("W1-T16243 criterion 3: an unknown id or an unreadable code catalog still refuses the plan", async () => {
  const unknown = "W1-T9999999";
  writeFileSync(planPath(satelliteRoot), record(CORE, "remudero", [unknown]));
  git(satelliteRoot, "commit", "-q", "-am", "unknown dependency");
  refusal(() => loadPlan(planPath(satelliteRoot)), unknown);
  refusal(() => loadPlanAtRef(satelliteRoot, "plan/tasks.yaml", "HEAD"), unknown);
  await assert.rejects(loadPlanAtRefAsync(satelliteRoot, "plan/tasks.yaml", "HEAD"), (e: unknown) =>
    e instanceof PlanError && e.message === `task ${CORE}: depends_on unknown task '${unknown}'`);

  // A code plan that cannot be read is not read as empty: the dependency stays unresolved, and nothing is held.
  writeFileSync(planPath(satelliteRoot), record(CORE, "remudero", [DEP]));
  resetCodeCatalogRootForTests(join(scratch, "no-such-checkout"));
  refusal(() => loadPlan(planPath(satelliteRoot)));
  refusal(() => loadPlan(planPath(satelliteRoot)));
  resetCodeCatalogRootForTests(codeRoot);
  writeFileSync(planPath(codeRoot), "- id: [unterminated\n");
  refusal(() => loadPlan(planPath(satelliteRoot)));
  assert.equal(codeCatalogReadCountForTests(), 1, "an unreadable plan is retried, never cached");
});

test("W1-T16243 criterion 4: the code catalog is read once per stamp", () => {
  loadPlan(planPath(satelliteRoot));
  loadPlan(planPath(satelliteRoot));
  assert.equal(codeCatalogReadCountForTests(), 1);

  const later = new Date(Date.now() + 60_000);
  utimesSync(planPath(codeRoot), later, later);
  loadPlan(planPath(satelliteRoot));
  assert.equal(codeCatalogReadCountForTests(), 2, "a changed monolith stamp reads it again");
  loadPlan(planPath(satelliteRoot));
  assert.equal(codeCatalogReadCountForTests(), 2);

  mkdirSync(join(codeRoot, "plan", "tasks.d"));
  loadPlan(planPath(satelliteRoot));
  assert.equal(codeCatalogReadCountForTests(), 3, "a new tasks.d stamp reads it again");
  const afterShards = new Date(Date.now() + 120_000);
  utimesSync(join(codeRoot, "plan", "tasks.d"), afterShards, afterShards);
  loadPlan(planPath(satelliteRoot));
  assert.equal(codeCatalogReadCountForTests(), 4, "a changed tasks.d stamp reads it again");
});

test("W1-T16243 criterion 5: own-repository reads, unreadable origins, other repos and kept dependencies are unchanged", async () => {
  // The code checkout's own repository: a plan whose origin names it.
  const own = checkout(scratch, "own", "git@github.com:owner/remudero.git", [record(CORE, "remudero", [DEP])]);
  refusal(() => loadPlan(planPath(own)));
  refusal(() => loadPlanAtRef(own, "plan/tasks.yaml", "HEAD"));
  // No readable origin (a temp fixture).
  const bare = checkout(scratch, "bare", undefined, [record(CORE, "remudero", [DEP])]);
  refusal(() => loadPlan(planPath(bare)));
  // A satellite task of the satellite's own repository, or of a third one.
  for (const repo of ["remudero-ops", "owner/remudero-ops", "someone-else"]) {
    writeFileSync(planPath(satelliteRoot), record(CORE, repo, [DEP]));
    refusal(() => loadPlan(planPath(satelliteRoot)));
  }
  assert.equal(codeCatalogReadCountForTests(), 0, "none of those reads the code checkout's plan");

  // A read that passes keepsUnseenDependency or preserve-external.
  writeFileSync(planPath(satelliteRoot), record(CORE, "remudero", [DEP]));
  refusal(() => loadPlanKeepingUnseenDependencies(planPath(satelliteRoot), () => false));
  assert.deepEqual(loadPlanKeepingUnseenDependencies(planPath(satelliteRoot), () => true).byId.get(CORE)?.depends_on, [DEP]);
  const blobs = [{ label: "satellite", text: record(CORE, "remudero", [DEP]) }];
  refusal(() => mergePlanBlobs(blobs, {}, { keepsUnseenDependency: () => false }));
  refusal(() => mergePlanBlobs(blobs));
  assert.deepEqual(mergePlanBlobs(blobs, {}, { dependencyMode: "preserve-external" }).byId.get(CORE)?.depends_on, [DEP]);
  await assert.rejects(loadPlanAtRefAsync(satelliteRoot, "plan/tasks.yaml", "HEAD", undefined, () => false));
  assert.equal(codeCatalogReadCountForTests(), 0, "no kept read consulted the code checkout's plan");
});
