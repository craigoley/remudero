/**
 * THE AFFECTED-REACH CENSUS'S COUNTER, moved out of test/the-affected-suite-reach-ratchet.test.ts (W1-T12526) so a
 * caller that must not start a test runner can count with it: src/lib/merged-ratchet-verdict.ts counts the merged
 * tree at merge time. Importing a `node:test` file runs its tests. The suite imports {@link measureReach} from here
 * and keeps its assertions.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import * as selector from "../src/lib/affected-suites.ts";

const SUITE = /^test\/.*\.test\.ts$/;
/** The code files the census reads: the tracked src, scripts, bin and test trees. */
export const REACH_CODE_RE = /^(?:src|scripts|bin|test)\/.+\.(?:ts|mts|mjs|js|cjs)$/;
/** The baseline the census records its three counts in. */
export const REACH_BASELINE = "scripts/affected-reach-baseline.json";
/** The three counts the baseline records, each a ceiling. */
export const REACH_FIELDS = ["importerCount", "largestScc", "medianReachPercent"];
// Built from two parts: the graph reads a whole quoted source path in a script as an edge.
const RUN_TASK = "src/run-task" + ".ts";

/**
 * @typedef {{ dependencies: Map<string, Set<string>>, importers: Map<string, Set<string>>, directImports: Map<string, Set<string>> }} Graph
 * @typedef {{ importerCount: number, largestScc: number, medianReachPercent: number }} Reach
 * @typedef {Reach & { importers: string[], resolution?: string }} Baseline
 */

/** @param {ReadonlyMap<string, string>} files @param {import("../src/lib/affected-suites.ts").AliasSource} aliases @returns {Graph} */
function graph(files, aliases) {
  assert.ok("buildAffectedSuitesGraph" in selector, "the selector must export its graph builder");
  // The alias map is the tree's own package.json, the same tree the census reads.
  return selector.buildAffectedSuitesGraph(files, [], aliases);
}

function reachable(start, edges) {
  const seen = new Set();
  const queue = [start];
  for (let i = 0; i < queue.length; i += 1) {
    const file = queue[i];
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...(edges.get(file) ?? []));
  }
  return seen;
}

/** @param {ReadonlyMap<string, string>} files @param {import("../src/lib/affected-suites.ts").AliasSource} aliases @returns {Baseline} */
export function measureReach(files, aliases) {
  const { dependencies, importers: reverse, directImports } = graph(files, aliases);
  const suites = [...dependencies.keys()].filter((f) => SUITE.test(f));
  const modules = [...dependencies.keys()].filter((f) => f.startsWith("src/"));
  assert.ok(suites.length > 0 && modules.length > 0, "the census needs source modules and suites");
  const importers = suites.filter((f) => directImports.get(f)?.has(RUN_TASK)).sort();
  const reach = modules.map((f) => [...reachable(f, reverse)].filter((p) => SUITE.test(p)).length)
    .sort((a, b) => a - b);
  const middle = Math.floor(reach.length / 2);
  const median = reach.length % 2 === 0 ? (reach[middle - 1] + reach[middle]) / 2 : reach[middle];

  return { importerCount: importers.length, largestScc: largestRing(dependencies, reverse).size, medianReachPercent: median * 100 / suites.length, importers };
}

/** The largest set of files that all reach each other. */
function largestRing(dependencies, reverse) {
  const seen = new Set();
  const order = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const dep of dependencies.get(file) ?? []) visit(dep);
    order.push(file);
  };
  for (const file of dependencies.keys()) visit(file);
  seen.clear();
  let largest = new Set();
  for (const file of order.reverse()) {
    if (seen.has(file)) continue;
    const component = new Set();
    const queue = [file];
    for (let i = 0; i < queue.length; i += 1) {
      const node = queue[i];
      if (seen.has(node)) continue;
      seen.add(node);
      component.add(node);
      queue.push(...(reverse.get(node) ?? []));
    }
    if (component.size > largest.size) largest = component;
  }
  return largest;
}

/** The members of the largest ring, each with the members it depends on.
 *  @param {ReadonlyMap<string, string>} files @param {import("../src/lib/affected-suites.ts").AliasSource} aliases @returns {Record<string, string[]>} */
export function importRing(files, aliases) {
  const { dependencies, importers } = graph(files, aliases);
  const ring = largestRing(dependencies, importers);
  return Object.fromEntries([...ring].sort().map((file) => [file, [...(dependencies.get(file) ?? [])].filter((dep) => ring.has(dep)).sort()]));
}

/** @param {ReadonlyMap<string, string>} files @returns {string[]} */
export function unreadableImports(files) {
  return unreadableImportSites(files).map((found) => found.site);
}

/**
 * Each unreadable import() or require() with its `site` (path:line, for the message) and its `key` (path, call and the
 * specifier's own text), so an inherited call is matched by what it imports, wherever an edit moves its line.
 * @param {ReadonlyMap<string, string>} files @returns {Array<{ site: string; key: string }>}
 */
export function unreadableImportSites(files) {
  // Keep the native parser out of the counts-only and merge-time callers of measureReach.
  const { parseSync } = createRequire(import.meta.url)("@swc/core");
  const sites = [];
  for (const [path, text] of files) {
    if (!REACH_CODE_RE.test(path) || !/^(?:src|test)\//.test(path)) continue;
    const source = text.replace(/^\uFEFF/, "");
    const bytes = Buffer.from(source);
    const visit = (node) => {
      if (node === null || typeof node !== "object") return;
      if (node.type === "CallExpression") {
        const { callee, arguments: [specifier] } = node;
        const dynamic = callee.type === "Import";
        const require = callee.type === "Identifier" && callee.value === "require";
        if ((dynamic || require) && (specifier?.spread || specifier?.expression.type !== "StringLiteral")) {
          // SWC spans start at 1 and count UTF-8 bytes.
          const line = bytes.subarray(0, callee.span.start - 1).toString().split(/\r\n|[\n\r\u2028\u2029]/).length;
          const call = `${dynamic ? "import" : "require"}()`;
          const span = specifier?.expression?.span;
          const text = span === undefined ? "" : bytes.subarray(span.start - 1, span.end - 1).toString().replace(/\s+/g, " ");
          sites.push({ site: `${path}:${line} ${call}`, key: `${path} ${call} ${specifier?.spread ? "..." : ""}${text}` });
        }
      }
      for (const child of Object.values(node)) visit(child);
    };
    try {
      visit(parseSync(source, { syntax: "typescript", decorators: true }));
    } catch (error) {
      throw new Error(`cannot scan module specifiers in ${path}: ${error.message}`, { cause: error });
    }
  }
  return sites;
}

/** A line that can carry a graph edge: an import, export-from or require, or a quoted repo path. */
const EDGE_LINE_RE = /\bimport\b|\brequire\s*\(|\bfrom\s*["'`]|["'`](?:src|scripts|bin|test|openapi|packages)["'`/]/;

/** The module specifiers buildAffectedSuitesGraph reads, including a specifier on a later line of a
 *  multiline import. Keep these patterns in step with `specifiers` in src/lib/affected-suites.ts. */
const MODULE_SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function edgeLines(text) {
  const lines = text.split("\n").filter((line) => EDGE_LINE_RE.test(line)).map((line) => line.trim());
  const specifiers = [];
  for (const pattern of MODULE_SPECIFIER_PATTERNS) {
    for (const match of text.matchAll(pattern)) specifiers.push(`specifier:${match[1]}`);
  }
  return [...lines, ...specifiers].sort().join("\n");
}

function packageImports(text) {
  if (text === null) return "null";
  try {
    return JSON.stringify(JSON.parse(text).imports ?? null);
  } catch (e) {
    return JSON.stringify({ unreadable: String(e) });
  }
}

/** Whether one path's change can move the census's counts: a code file added or removed, a code file whose
 *  edge lines differ, or a package.json whose `imports` map differs. Any other change leaves the graph as it was. */
export function changesReach(path, before, after) {
  if (path === "package.json") return packageImports(before) !== packageImports(after);
  if (!REACH_CODE_RE.test(path)) return false;
  if (before === null || after === null) return before !== after;
  return edgeLines(before) !== edgeLines(after);
}
