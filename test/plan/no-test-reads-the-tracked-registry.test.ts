// @source-text-subject: this census checks how tests name the tracked registry files.
// @census-reads: test/ — test source files and their helpers.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { readFileIfExists } from "#src/lib/fs-race-safe.js";
import { parseInstanceRegistry, requirePrimaryInstance } from "#src/lib/instance-registry.js";
import { loadManagedRepos } from "#src/lib/managed-repos.js";
import { instanceRegistryFixture, registryFixtureCheckout } from "#test/helpers/registry-fixtures.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const filename = String.raw`(?:daemon-instances\.yaml|managed-repos\.json)`;
const tracked = String.raw`\.remudero/${filename}`;
const checkout = String.raw`(?:REPO_ROOT|repoRoot\s*\(\s*\)|process\.cwd\s*\(\s*\))`;
const pathArgument = String.raw`(?:["']${tracked}["']|["']\.remudero["']\s*,\s*["']${filename}["'])`;
const checkoutReferences = [
  // These constructions can be stored in a variable and passed to a reader later.
  new RegExp(String.raw`\b(?:join|resolve)\s*\(\s*${checkout}\s*,\s*${pathArgument}`, "g"),
  new RegExp(String.raw`\$\{\s*${checkout}\s*\}/${tracked}`, "g"),
  new RegExp(String.raw`\b(?:readFile(?:Sync|IfExists)?|open(?:Sync)?|createReadStream|copyFile(?:Sync)?|cpSync)\s*\(\s*["'\x60](?:\./)?${tracked}["'\x60]`, "g"),
  new RegExp(String.raw`\b(?:loadManagedRepos|managedReposPath|readInstanceRegistryText|daemonInstanceRegistryPath|knownPlanRepos)\s*\(\s*${checkout}(?=\s*[,\)])`, "g"),
];
const moduleRelative = new RegExp(String.raw`\bnew URL\s*\(\s*["']((?:\.{1,2}/)*${tracked})["']\s*,\s*import\.meta\.url\s*\)`, "g");
const moduleDirectory = new RegExp(String.raw`\b(?:join|resolve)\s*\(\s*import\.meta\.dirname\s*,\s*((?:["']\.{1,2}["']\s*,\s*)*)(${pathArgument})`, "g");
const checkoutPaths = new Set(["daemon-instances.yaml", "managed-repos.json"]
  .map((name) => join(REPO_ROOT, ".remudero", name)));

function trackedRegistryReferences(source: string, file: string): string[] {
  if (!/daemon-instances\.yaml|managed-repos\.json|(?:loadManagedRepos|managedReposPath|readInstanceRegistryText|daemonInstanceRegistryPath|knownPlanRepos)\s*\(/.test(source)) return [];
  // Keep line breaks for diagnostics while skipping prose on comment-only lines.
  const code = source.replace(/^[ \t]*(?:\/\/|\/\*|\*|#).*$/gm, "");
  const paths = [...code.matchAll(moduleRelative)]
    .filter((match) => checkoutPaths.has(resolve(dirname(file), match[1])));
  const moduleJoins = [...code.matchAll(moduleDirectory)].filter((match) => {
    const parts = [...(match[1] + match[2]).matchAll(/["']([^"']+)["']/g)].map((part) => part[1]);
    return checkoutPaths.has(resolve(dirname(file), ...parts));
  });
  return [...paths, ...moduleJoins, ...checkoutReferences.flatMap((pattern) => [...code.matchAll(pattern)])]
    .map((match) => `${relative(REPO_ROOT, file)}:${code.slice(0, match.index).split("\n").length} ${match[0]}`);
}

test("W1-T13759 criterion 1: tests never read the checkout's tracked registry or managed list", () => {
  const testRoot = join(REPO_ROOT, "test");
  const sources = readdirSync(testRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]sx?|sh)$/.test(entry.name));
  assert.ok(sources.some((entry) => entry.name === "managed-repos.test.ts"), "the census must see the test tree");
  const violations = sources.flatMap((entry) => {
    const file = join(entry.parentPath, entry.name);
    const source = readFileIfExists(file);
    return source === undefined ? [] : trackedRegistryReferences(source, file);
  });
  assert.deepEqual(violations.sort(), [], "use #test/helpers/registry-fixtures.js for checkout registry data");
});

test("W1-T13759 criterion 2: the fixture copies parse through the instance and managed repository readers", (t) => {
  const { root, registryPath } = registryFixtureCheckout(t);
  const text = readFileSync(registryPath, "utf8");
  assert.equal(text, instanceRegistryFixture);
  const registry = parseInstanceRegistry(text);
  assert.equal(requirePrimaryInstance(registry).name, "core");
  assert.ok(registry.instances.some((instance) => instance.repo === "craigoley/wreckterra"));
  const managed = loadManagedRepos(root);
  assert.deepEqual(managed.find((repo) => repo.repo === "wreckterra"), { owner: "craigoley", repo: "wreckterra" });
  assert.ok(managed.every((repo) => repo.repo !== "remudero"));
});
