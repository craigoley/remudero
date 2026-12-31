import assert from "node:assert/strict";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { parseSync, type CallExpression, type StringLiteral, type TemplateElement } from "@swc/core";

import { withTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: the census checks which source files name a plan path or call a plan reader.
// @census-reads: src/ scripts/plan-reader-catalog-baseline.json
const baselinePath = "scripts/plan-reader-catalog-baseline.json";
const planPath = /(?:^|[\\/])tasks\.yaml$/;
const planModule = "src/lib/plan.ts";
/** Every call that reads a checkout's task plan without naming its path: plan.ts's checkout and ref loaders, the
 *  gardener inventory, and the wrappers other modules export so their callers never name a plan.ts loader. */
const planLoaders = new Set([
  // src/lib/plan.ts: each exported loadPlan* except loadPlanFromYaml, which parses text its caller already holds.
  "loadPlan", "loadPlanAtRef", "loadPlanAtRefAsync", "loadPlanAtRefQuarantiningAsync", "loadPlanForLayout", "loadPlanKeepingUnseenDependencies",
  "loadPlanQuarantiningDuplicates", "loadPlanReusingParses",
  "planInventory",
  "loadTargetPlanForReload", "loadTargetPlanOrEmptyWhenAbsent", "loadTargetPlanQuarantiningDuplicates",
  "loadDaemonPlan", "daemonPlanReaders", "syncPlanFromOrigin", "syncPlanFromOriginAsync", "syncPlanOrRefuse",
  "syncPlanOrRefuseAsync",
  "loadLocalReleasePlan", "loadPublicPlanWithDeferredDependencies", "readReleasePublicPlan",
  "readServePlanAtRef", "readServePlanOffLoop", "threadPlanLoad", "readLadderPlan", "readPlanBase",
]);
const planLoaderText = new RegExp(`${[...planLoaders].join("|")}|tasks\\.yaml`);

function isPlanReaderCallee(callee: CallExpression["callee"]): boolean {
  switch (callee.type) {
    case "ParenthesisExpression":
      return isPlanReaderCallee(callee.expression);
    case "OptionalChainingExpression":
      return callee.base.type === "MemberExpression" && isPlanReaderCallee(callee.base);
    case "BinaryExpression":
      return callee.operator === "??" && (isPlanReaderCallee(callee.left) || isPlanReaderCallee(callee.right));
  }
  const name = callee.type === "MemberExpression" ? callee.property : callee;
  return name.type === "Identifier" && planLoaders.has(name.value);
}

function containsPlanReader(node: unknown): boolean {
  if (node === null || typeof node !== "object") return false;
  const syntax = node as CallExpression | StringLiteral | TemplateElement;
  if (syntax.type === "CallExpression" && isPlanReaderCallee(syntax.callee)) return true;
  if (syntax.type === "StringLiteral" && planPath.test(syntax.value)) return true;
  if (syntax.type === "TemplateElement" && planPath.test(syntax.cooked ?? syntax.raw)) return true;
  return Object.values(node).some(containsPlanReader);
}

function planReaders(root: string): string[] {
  return globSync("src/**/*.ts", { cwd: root, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => relative(root, join(file.parentPath, file.name)).split(sep).join("/"))
    .filter(file => {
      const source = readFileSync(join(root, file), "utf8");
      if (!planLoaderText.test(source)) return false;
      return containsPlanReader(parseSync(source, { syntax: "typescript" }));
    })
    .sort();
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertCatalogCensus(readers: readonly string[], baseline: unknown): void {
  assert.ok(Array.isArray(baseline), `${baselinePath} must contain an array`);
  const listed = new Set<string>();
  const problems: string[] = [];
  for (const entry of baseline as unknown[]) {
    if (entry === null || typeof entry !== "object" || !("file" in entry) || !nonBlank(entry.file)) {
      problems.push(`invalid catalog entry: ${JSON.stringify(entry)}`);
      continue;
    }
    const { file } = entry;
    const catalog = "catalog" in entry ? entry.catalog : undefined;
    const hasReason = "reason" in entry && nonBlank(entry.reason);
    const hasTask = "task" in entry && typeof entry.task === "string" && /^W1-T[0-9]+[A-Za-z]?$/.test(entry.task);
    if (catalog === "public-by-design" && !hasReason) {
      problems.push(`${file}: public-by-design requires a non-empty reason`);
    } else if (catalog === "gap" && !hasTask && !hasReason) {
      problems.push(`${file}: gap requires a W1-T task id or a non-empty reason`);
    } else if (catalog !== "public-by-design" && catalog !== "gap" && catalog !== "two-catalog") {
      problems.push(`${file}: unknown catalog ${JSON.stringify(catalog)}`);
    }
    if (listed.has(file)) problems.push(`${file}: duplicate baseline entry`);
    listed.add(file);
  }

  const discovered = new Set(readers);
  for (const file of discovered) {
    if (!listed.has(file)) problems.push(`${file}: plan reader missing from ${baselinePath}`);
  }
  for (const file of listed) {
    if (!discovered.has(file)) problems.push(`${file}: stale baseline entry`);
  }
  if (problems.length > 0) assert.fail(problems.join("\n"));
}

test("W1-T14832 criterion 1: names every unlisted source file that calls a plan reader or names the plan path", async () => {
  await withTempDir("plan-reader-census", root => {
    mkdirSync(join(root, "src", "nested"), { recursive: true });
    const sources = {
      "src/load.ts": "loadPlan(path);",
      "src/nested/fallback.ts": "(deps.plan ?? loadPlan)(path);",
      "src/nested/inventory.ts": "planInventory\n  (root, state);",
      "src/nested/joined-path.ts": 'const planFile = join(root, "plan", "tasks.yaml");',
      "src/nested/layout.ts": "loadPlanForLayout(resolveRepoLayout(root));",
      "src/nested/optional-call.ts": "deps.planInventory?.(root, state);",
      "src/nested/optional-member.ts": "deps?.loadPlan(path);",
      "src/nested/override.ts": "(deps.loadPlan ?? instancePlanLoader(root))(path);",
      "src/nested/relative-path.ts": 'const planFile = "plan/tasks.yaml";',
      "src/nested/template-path.ts": 'const planFile = `${root}/plan/tasks.yaml`;',
      "src/nested/wrapper.ts": "const plan = loadTargetPlanForReload(path, repo);",
      "src/nested/yaml-text.ts": "loadPlanFromYaml(text, label);",
      "src/nested/comment.ts": '// loadPlan(path) reads "plan/tasks.yaml"',
      "src/nested/declaration.ts": "function loadPlan() {}",
      "src/nested/reference.ts": "register(deps?.loadPlan);",
    };
    for (const [file, source] of Object.entries(sources)) writeFileSync(join(root, file), source);

    const readers = planReaders(root);
    assert.deepEqual(readers, [
      "src/load.ts",
      "src/nested/fallback.ts",
      "src/nested/inventory.ts",
      "src/nested/joined-path.ts",
      "src/nested/layout.ts",
      "src/nested/optional-call.ts",
      "src/nested/optional-member.ts",
      "src/nested/override.ts",
      "src/nested/relative-path.ts",
      "src/nested/template-path.ts",
      "src/nested/wrapper.ts",
    ]);
    assert.throws(() => assertCatalogCensus(readers, []), {
      message: readers.map(file => `${file}: plan reader missing from ${baselinePath}`).join("\n"),
    });
  });
});

test("W1-T14832 criterion 2: requires valid catalog entries and rejects stale files", () => {
  const file = "src/reader.ts";
  const readers = [file];
  for (const entry of [
    { file, catalog: "two-catalog" },
    { file, catalog: "public-by-design", reason: "Checks the public checkout's plan bytes." },
    { file, catalog: "gap", task: "W1-T14834" },
    { file, catalog: "gap", reason: "Advisory report only." },
  ]) {
    assertCatalogCensus(readers, [entry]);
  }

  assert.throws(() => assertCatalogCensus(readers, [{ file, catalog: "public" }]),
    /src\/reader\.ts: unknown catalog/);
  assert.throws(() => assertCatalogCensus(readers, [{ file, catalog: "public-by-design", reason: "  " }]),
    /src\/reader\.ts: public-by-design requires a non-empty reason/);
  assert.throws(() => assertCatalogCensus(readers, [{ file, catalog: "gap", task: "W1-Tbad", reason: "" }]),
    /src\/reader\.ts: gap requires a W1-T task id or a non-empty reason/);
  assert.throws(() => assertCatalogCensus([], [{ file, catalog: "two-catalog" }]),
    /src\/reader\.ts: stale baseline entry/);
});

test("W1-T14832 criterion 3: the committed baseline covers the current plan readers", () => {
  const readers = planReaders(REPO_ROOT);
  assert.ok(readers.includes("src/lib/plan.ts"), "the census must find the checkout's plan loader");
  const exported = new Map<string, string>();
  for (const file of globSync("src/**/*.ts", { cwd: REPO_ROOT })) {
    for (const match of readFileSync(join(REPO_ROOT, file), "utf8").matchAll(/^export (?:async )?function (\w+)/gm)) {
      exported.set(match[1]!, file.split(sep).join("/"));
    }
  }
  const planModuleLoaders = [...exported].filter(([name, file]) =>
    file === planModule && name.startsWith("loadPlan") && name !== "loadPlanFromYaml").map(([name]) => name);
  assert.ok(planModuleLoaders.includes("loadPlanForLayout"), `the census must read ${planModule}'s exports`);
  assert.deepEqual(planModuleLoaders.filter(name => !planLoaders.has(name)), [],
    `every ${planModule} loader must be a recognised plan reader`);
  assert.deepEqual([...planLoaders].filter(name => !exported.has(name)), [],
    "every recognised plan reader must still be an exported src function");
  const baseline: unknown = JSON.parse(readFileSync(join(REPO_ROOT, baselinePath), "utf8"));
  assertCatalogCensus(readers, baseline);
});
