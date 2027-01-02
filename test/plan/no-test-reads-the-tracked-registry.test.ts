// @source-text-subject: checkout registry and managed-list dependencies in test source.
// @census-reads: test/
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { parseInstanceRegistry } from "#src/lib/instance-registry.js";
import { loadManagedRepos, managedReposPath } from "#src/lib/managed-repos.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MANAGED_LIST_READERS = ["test/managed-repos.test.ts", "test/w1-t143-diff-coverage.test.ts"];

// A checkout path can be built at the read or stored for a later reader. A bare filename
// in a write, a test title, or a fixture payload does not establish a checkout dependency.
function trackedPath(filename: string): RegExp {
  const escaped = filename.replaceAll(".", "\\.");
  return new RegExp([
    String.raw`\b(?:join|resolve)\(\s*(?:REPO_ROOT|repoRoot\(\)|process\.cwd\(\))\s*,\s*["']\.remudero(?:/|["']\s*,\s*["'])${escaped}["']`,
    String.raw`\b(?:readFile(?:Sync)?|copyFileSync|createReadStream)\(\s*["'](?:\./)?\.remudero/${escaped}["']`,
    String.raw`\bnew URL\(\s*["'](?:\.\./)+\.remudero/${escaped}["']\s*,\s*import\.meta\.url`,
  ].join("|"));
}

test("test/plan/no-test-reads-the-tracked-registry.test.ts", () => {
  const registryPath = trackedPath("daemon-instances.yaml");
  const managedPath = trackedPath("managed-repos.json");
  const registryReader = /\b(?:daemonInstanceRegistryPath|readInstanceRegistryText|knownPlanRepos)\(\s*REPO_ROOT\s*[,)]/;
  const managedReader = /\b(?:loadManagedRepos|managedReposPath|knownPlanRepos)\(\s*REPO_ROOT\s*[,)]/;
  // This CLI path resolves the checkout internally before loading the managed list.
  const issuesFromCheckout = /\bcallMain\(t,\s*\["node",\s*"run-task\.js",\s*"issues",\s*"--dry-run"\]/;
  const registryReads: string[] = [];
  const managedReads: string[] = [];

  for (const entry of readdirSync(join(REPO_ROOT, "test"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]s$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    if (path === import.meta.filename) continue;
    const text = readFileSync(path, "utf8");
    const name = relative(REPO_ROOT, path);
    if (registryPath.test(text) || registryReader.test(text)) registryReads.push(name);
    if (managedPath.test(text) || managedReader.test(text) || issuesFromCheckout.test(text)) managedReads.push(name);
  }

  assert.deepEqual({ registry: registryReads.sort(), managed: managedReads.sort() }, { registry: [], managed: MANAGED_LIST_READERS });
});

test("W1-T13759 criterion 2: the checkout readers parse both fixture copies", async (t) => {
  const { registryFixture } = await import("#test/helpers/registry-fixtures.js");
  const { root, registryPath } = registryFixture(t);
  const { instances } = parseInstanceRegistry(readFileSync(registryPath, "utf8"));
  assert.deepEqual(instances.filter((instance) => instance.primary).map(({ name, repo }) => [name, repo]), [["core", "craigoley/remudero"]]);
  const raw: { repos: string[] } = JSON.parse(readFileSync(managedReposPath(root), "utf8"));
  assert.ok(raw.repos.includes("craigoley/wreckterra"));
  assert.deepEqual(loadManagedRepos(root).map(({ owner, repo }) => `${owner}/${repo}`), raw.repos);
});
